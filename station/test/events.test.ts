// GET /events: what is written told as it is written (each device makes its sidebar and a thread's summary itself),
// one `session` event per burst, the shared chat list by what changed, `read` only to its viewer, job logs as they grow; and each event with its id (the station's run, its number), what was told
// told again to a stream that takes over from another or comes back after its link went (`since`).
import type { Clock } from "effect";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { changedKeysFromMemos, Events, type EventsDeps, mergeOverviewPatchJson, OVERVIEW_VIEWER_BATCH, overviewChangedKeys, overviewComparable, overviewComparableMemo, overviewProjectedTag, serializeRawOverview } from "../src/api/events.ts";
import { log } from "../src/ops/log.ts";
import { KEPT_MS } from "../src/api/event-log.ts";
import type { StoreChange } from "../src/store/rows.ts";
import { Store } from "../src/store/store.ts";
import { given, settle, testClock } from "./hub-fakes.ts";

const viewer = (email: string) => ({ sub: email, email, name: email, role: "member", workspace: "w", device: "d" });

/// A station process's events. `handover`: what goes over to the next process; `db`: the rows and overview of another's
/// (the same station's, in the next process).
function setup(clock?: Clock.Clock, handover?: EventsDeps["handover"], db?: { rows: Record<string, any[]>; overview: { running: number } }, host: EventsDeps["host"] = async () => ({ cpu: 1 })) {
  let listener: (c: StoreChange) => void = () => {};
  const rows: Record<string, any[]> = db?.rows ?? { "a@x": [{ id: "1", title: "one" }], "b@x": [] };
  const overview = db?.overview ?? { running: 0 };
  const reads: string[] = [];
  const readers: any = {
    read: async (op: string, args: any) => {
      reads.push(op);
      if (op === "summary") return JSON.stringify({ key: args.key });
      // The shared chat list (read/views.ts sharedOf): here a@x's rows.
      if (op === "sharedOf") {
        const all = rows["a@x"] ?? [];
        return JSON.stringify({ rows: all, scope: args.sessions === null ? null : [...args.sessions, ...all.map((r) => r.id)] });
      }
      throw new Error(op);
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "events-"));
  const events = new Events({
    readers,
    // What is said is told as the store wrote it, never read first (no `entries` read here).
    said: (_thread, entries) => entries.map((e) => ({ n: e.n, text: "hi" })),
    subscribe: (l) => ((listener = l), () => {}),
    host,
    jobLog: (id) => (id === "j" ? join(dir, "j.log") : null),
    logNow: async (id) => (id === "j" ? { text: require("node:fs").readFileSync(join(dir, "j.log"), "utf8"), outputAt: 7 } : null),
    sessionExists: (key) => key !== "gone",
    clock,
    handover,
  });
  events.follow({ overview: async () => ({ ...overview }) });
  return { events, rows, reads, readers, overview, change: (c: StoreChange) => listener(c), dir };
}

/// Reads a stream's events as they come.
function reader(body: AsyncIterable<Buffer>) {
  const it = body[Symbol.asyncIterator]();
  const got: { id?: string; event?: string; data?: any; raw: string }[] = [];
  let pump: Promise<void> | null = null;
  const more = () =>
    (pump ??= (async () => {
      for (;;) {
        const next = await it.next();
        if (next.done) return;
        const raw = next.value.toString();
        const m = /^(?:id: ([0-9a-f]+\.\d+)\n)?event: (.+)\ndata: (.*)\n\n$/.exec(raw);
        // Protocol frames (`made` preamble and `replay-end` zero-cursor marker) are kept as `{ raw }` alone.
        got.push(m && m[2] !== "made" && m[2] !== "replay-end" ? { id: m[1], event: m[2], data: JSON.parse(m[3]!), raw } : { raw });
      }
    })());
  more();
  return { got, close: () => it.return?.() };
}
/// Each overview a stream was told, whole (`overview`) or as a patch over the one before (`overview-patch`, every stream
/// takes since OLDEST_CORE 11846): `data` the overview as its client holds it then, `patch` whether it came as one.
function toldOverviews(got: { id?: string; event?: string; data?: any }[]) {
  const out: { id?: string; event: string; patch: boolean; data: any }[] = [];
  let now: any = undefined;
  for (const e of got) {
    if (e.event === "overview") now = structuredClone(e.data);
    else if (e.event === "overview-patch") {
      now = { ...(now ?? {}), ...(e.data.set ?? {}) };
      for (const k of e.data.del ?? []) delete now[k];
      const rows = e.data.profilesPatch?.set ?? [];
      // (a copy: the snapshot before keeps its own rows)
      if (rows.length > 0) now.profiles = [...(now.profiles ?? [])];
      for (const row of rows) {
        const at = now.profiles.findIndex((p: any) => p?.id === row.id);
        if (at >= 0) now.profiles[at] = row;
      }
    } else continue;
    out.push({ id: e.id, event: e.event, patch: e.event === "overview-patch", data: now });
  }
  return out;
}
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

/// The process before, as the next one finds it (run/hub.json): the one that handed over (every one of a test is this
/// process), gone once `gone` is.
const previous = (gone: Promise<void> = Promise.resolve()) => ({ pid: process.pid, gone });

/// Opens a@x's stream from `since`: whether it was resumed, and what it is told.
async function opened(events: Events, since: string | null = null) {
  const answer = await events.open(viewer("a@x"), "zh", false, [], [], since);
  assert.equal(answer.headers["stillfail-usage-days"], "1");
  return { resumed: (answer.headers as Record<string, string>)["stillfail-resumed"] === "1", ...reader(answer.body as AsyncIterable<Buffer>) };
}

test("the first change can remove a shared chat", async () => {
  const { events, rows, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const stream = await opened(events);
  rows["a@x"] = [];
  change({ type: "threadRemoved", id: 1, ws: "w" });
  await settle();
  assert.ok(stream.got.some((e) => e.event === "chat-shared-removed" && e.data.id === "1"));
  await stream.close();
});

test("shared changes are kept while another stream follows", async () => {
  const { events, rows, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const other = await opened(events);
  const shared = await opened(events);
  change({ type: "session", key: "1" });
  await settle();
  const heard = shared.got.findLast((e) => e.id)!.id!;
  await shared.close();
  rows["a@x"] = [...rows["a@x"]!, { id: "2", title: "new", ws: "w" }];
  change({ type: "session", key: "2" });
  await settle();
  const back = await opened(events, heard);
  await settle();
  assert.equal(back.resumed, true);
  assert.ok(back.got.some((e) => e.event === "chat-shared" && e.data.id === "2"));
  await back.close();
  await other.close();
});

test("a shared chat moving between workspaces is removed from the old one, including on replay", async () => {
  const { events, rows, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const from = await opened(events);
  const answer = await events.open({ ...viewer("b@x"), workspace: "other", home: false }, "zh", false, [], [], null);
  const to = reader(answer.body as AsyncIterable<Buffer>);
  change({ type: "session", key: "1" });
  await settle();
  const heard = from.got.findLast((e) => e.id)!.id!;
  await from.close();
  rows["a@x"] = [{ id: "1", title: "one", ws: "other" }];
  change({ type: "session", key: "1" });
  await settle();
  const back = await opened(events, heard);
  await settle();
  assert.equal(back.resumed, true);
  assert.ok(back.got.some((e) => e.event === "chat-shared-removed" && e.data.id === "1"));
  assert.ok(to.got.some((e) => e.event === "chat-shared" && e.data.id === "1"));
  await back.close();
  await to.close();
});

test("changes while the first shared list is read are included in its baseline", async () => {
  const { events, rows, readers, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "old", ws: "w" }];
  const read = readers.read;
  let finish: (() => void) | undefined;
  readers.read = async (op: string, args: unknown) => {
    if (op !== "sharedOf" || finish) return read(op, args);
    const captured = await read(op, args);
    return new Promise<string>((resolve) => { finish = () => resolve(captured); });
  };
  const opening = opened(events);
  await settle();
  assert.ok(finish);
  rows["a@x"] = [{ id: "1", title: "new", ws: "w" }];
  change({ type: "session", key: "1" });
  await settle();
  finish();
  const stream = await opening;
  await settle();
  rows["a@x"] = [{ id: "1", title: "old", ws: "w" }];
  change({ type: "session", key: "1" });
  await settle();
  assert.ok(stream.got.some((e) => e.event === "chat-shared" && e.data.title === "old"));
  await stream.close();
});

test("handover updates only changed shared rows from an older row version", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  const stable = { id: "2", ws: "w", lastActiveAt: 20 };
  before.rows["a@x"] = [{ id: "1", ws: "w", lastActiveAt: 30 }, stable];
  const lost = await opened(before.events);
  before.change({ type: "session", key: "1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await before.events.handOver();
  await lost.close();
  const handed = JSON.parse(readFileSync(file, "utf8"));
  const corrected = { id: "1", ws: "w", lastActiveAt: 10 };
  before.rows["a@x"] = [stable, corrected];
  for (const rowVersion of [undefined, 2, 3, 4, 5, 6]) {
    handed.shared.rowVersion = rowVersion;
    writeFileSync(file, JSON.stringify(handed));
    const after = setup(time.clock, { file, previous: previous() }, before);
    // The previous process is gone. Hand over again while its file is still being read.
    await Promise.resolve();
    await after.events.handOver();
    assert.deepEqual(after.reads.filter((op) => op === "sharedOf"), ["sharedOf"]);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).shared.rowVersion, 7);
    const next = setup(time.clock, { file, previous: previous() }, after);
    const back = await opened(next.events, heard);
    await settle();
    assert.equal(back.resumed, true);
    assert.deepEqual(back.got.filter((e) => e.event === "chat-shared").map((e) => e.data), [corrected]);
    assert.ok(!next.reads.includes("sharedOf"), "same version reuses the baseline");
    await back.close();
  }
});

test("rows handed over as running are read again once the sessions are taken up, whichever comes first", async () => {
  const row = (process: string, pending: number) => ({ id: "1", ws: "w", agents: [{ key: "s1", process, pending }] });
  for (const upFirst of [true, false]) {
    for (const gone of [true, false]) {
      const time = testClock();
      const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
      const before = setup(time.clock, { file, previous: previous() });
      before.rows["a@x"] = [row("running", 0), { id: "2", ws: "w", agents: [{ key: "s2", process: "cold", pending: 0 }] }];
      const lost = await opened(before.events);
      before.change({ type: "session", key: "s1" });
      await settle();
      const heard = lost.got.findLast((e) => e.id)!.id!;
      await before.events.handOver();
      await lost.close();
      let end = () => {};
      const next = setup(time.clock, { file, previous: previous(new Promise<void>((r) => (end = r))) }, before);
      // (its process did not live through the hand-over, or it did and nothing of it changed)
      if (gone) before.rows["a@x"]![0] = row("cold", 2);
      if (upFirst) next.events.sessionsTakenUp();
      end();
      await settle();
      if (!upFirst) next.events.sessionsTakenUp();
      const back = await opened(next.events, heard);
      await settle();
      assert.equal(back.resumed, true);
      assert.ok(next.reads.includes("sharedOf"), "read again");
      assert.deepEqual(back.got.filter((e) => e.event === "chat-shared").map((e) => e.data), gone ? [row("cold", 2)] : []);
      await back.close();
    }
  }
});

test("an old handover without a shared baseline cannot resume a shared stream", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  const lost = await opened(before.events);
  before.change({ type: "session", key: "1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await before.events.handOver();
  const handed = JSON.parse(readFileSync(file, "utf8"));
  delete handed.shared;
  writeFileSync(file, JSON.stringify(handed));
  const after = setup(time.clock, { file, previous: previous() }, before);
  const back = await opened(after.events, heard);
  await settle();
  assert.equal(back.resumed, false);
  assert.ok(back.got.some((e) => e.event === "missed"));
  await lost.close();
  await back.close();
});

test("a failed shared update ends its stream and prevents resuming across the missing change", async () => {
  const { events, rows, readers, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const stream = await opened(events);
  change({ type: "session", key: "1" });
  await settle();
  const heard = stream.got.findLast((e) => e.id)!.id!;
  const read = readers.read;
  let fail = true;
  readers.read = (op: string, args: unknown) => {
    if (op === "sharedOf" && fail) { fail = false; return Promise.reject(new Error("reader failed")); }
    return read(op, args);
  };
  rows["a@x"] = [...rows["a@x"]!, { id: "2", title: "new", ws: "w" }];
  change({ type: "session", key: "2" });
  await settle();
  assert.equal(events.inUse(), false);
  const back = await opened(events, heard);
  await settle();
  assert.equal(back.resumed, false);
  assert.ok(back.got.some((e) => e.event === "missed"));
  await back.close();
});

test("several shared streams read the initial list only once", async () => {
  const { events, reads } = setup(testClock().clock);
  const [first, second] = await Promise.all([opened(events), opened(events)]);
  assert.equal(reads.filter((op) => op === "sharedOf").length, 1);
  await first.close();
  await second.close();
});

test("the first change after a shared stream opens tells its chat", async () => {
  const { events, rows, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const stream = await opened(events);
  await settle();
  rows["a@x"] = [...rows["a@x"]!, { id: "2", title: "new", ws: "w" }];
  change({ type: "session", key: "2" });
  await settle();
  assert.ok(stream.got.some((e) => e.event === "chat-shared" && e.data.id === "2"));
  await stream.close();
});

test("a shared stream coming back is told a chat created while nobody followed", async () => {
  const { events, rows, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const lost = await opened(events);
  change({ type: "session", key: "1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await lost.close();
  rows["a@x"] = [...rows["a@x"]!, { id: "2", title: "new", ws: "w" }];
  change({ type: "session", key: "2" });
  await settle();
  const back = await opened(events, heard);
  await settle();
  assert.equal(back.resumed, true);
  assert.ok(back.got.some((e) => e.event === "chat-shared" && e.data.id === "2"));
  await back.close();
});

test("a stream coming back says where the log was as it joined: what it tells up to there is told again, after it as it happens", async () => {
  const { events, rows, change } = setup(testClock().clock);
  rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const lost = await opened(events);
  change({ type: "session", key: "1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await lost.close();
  rows["a@x"] = [...rows["a@x"]!, { id: "2", title: "new", ws: "w" }];
  change({ type: "session", key: "2" });
  await settle();
  const answer = await events.open(viewer("a@x"), "zh", false, [], [], heard);
  const back = reader(answer.body as AsyncIterable<Buffer>);
  const head = (answer.headers as Record<string, string>)["stillfail-head"]!;
  await settle();
  const n = (id: string) => Number(id.split(".")[1]);
  const told = (id: string) => back.got.find((e) => e.event === "chat-shared" && e.data.id === id && e.id);
  assert.ok(told("2") && n(told("2")!.id!) <= n(head), `${head} ${told("2")?.id}`);
  rows["a@x"] = [...rows["a@x"]!, { id: "3", title: "later", ws: "w" }];
  change({ type: "session", key: "3" });
  await settle();
  assert.ok(told("3") && n(told("3")!.id!) > n(head), `${head} ${told("3")?.id}`);
  // Not resumed: none said.
  const answered = await events.open(viewer("a@x"), "zh", false, [], [], null);
  assert.equal((answered.headers as Record<string, string>)["stillfail-head"], undefined);
  const fresh = reader(answered.body as AsyncIterable<Buffer>);
  await fresh.close();
  await back.close();
});

test("a shared stream coming back after station handover is told a chat created while away", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  before.rows["a@x"] = [{ id: "1", title: "one", ws: "w" }];
  const lost = await opened(before.events);
  before.change({ type: "session", key: "1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await lost.close();
  await before.events.handOver();
  const after = setup(time.clock, { file, previous: previous() }, before);
  await settle();
  after.rows["a@x"] = [...after.rows["a@x"]!, { id: "2", title: "new", ws: "w" }];
  after.change({ type: "session", key: "2" });
  await settle();
  const back = await opened(after.events, heard);
  await settle();
  assert.equal(back.resumed, true);
  assert.ok(back.got.some((e) => e.event === "chat-shared" && e.data.id === "2"));
  await back.close();
});

test("station handover preserves viewer display names so shared chats do not replay", async () => {
  const time = testClock();
  const dir = mkdtempSync(join(tmpdir(), "events-handover-names-"));
  const file = join(dir, "events.json");
  const make = (handover: EventsDeps["handover"], initialNames?: Map<string, string>) => {
    let listener: (c: StoreChange) => void = () => {};
    const names = initialNames ?? new Map<string, string>();
    const readers: any = {
      names,
      read: async (op: string, args: any) => {
        if (op === "summary") return JSON.stringify({ key: args.key });
        if (op === "sharedOf") {
          const all = [{ id: "1", title: "one", ws: "w", author: names.get("a@x") ?? "a@x" }];
          return JSON.stringify({ rows: all, scope: args.sessions === null ? null : [...args.sessions, "1"] });
        }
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
      clock: time.clock,
      handover,
    });
    events.follow({ overview: async () => ({ running: 0 }) });
    return { events, readers, change: (c: StoreChange) => listener(c) };
  };
  const before = make({ file, previous: { pid: null, gone: Promise.resolve() } }, new Map([["a@x", "Alice"]]));
  const stream = await opened(before.events);
  before.change({ type: "session", key: "1" });
  await settle();
  const heard = stream.got.findLast((e) => e.id)!.id!;
  await before.events.handOver();
  await stream.close();
  const after = make({ file, previous: previous() });
  await settle();
  assert.equal(after.readers.names.get("a@x"), "Alice");
  const back = await opened(after.events, heard);
  await settle();
  assert.equal(back.resumed, true);
  assert.deepEqual(back.got.filter((e) => e.event === "chat-shared"), []);
  await back.close();
});

test("changes are told as events, read only to its viewer, shared chat list once for everyone", async () => {
  const { events, rows, change, reads } = setup(testClock().clock);
  const a = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  const b = reader((await events.open(viewer("b@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  await settle();
  assert.equal(a.got[0]!.raw, "retry: 3000\n\n");
  assert.equal(a.got[1]!.raw, `event: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`, "told first it makes its rows from the shared list");
  rows["a@x"] = [{ id: "1", title: "one" }, { id: "2", title: "two" }];
  reads.length = 0;
  // A burst: one `session` event and one shared chat list read for everyone.
  change({ type: "session", key: "s" });
  change({ type: "session", key: "s" });
  change({ type: "session", key: "gone" });
  change({ type: "read", viewer: "b@x", thread: 3, n: 9 });
  await settle();
  const ofA = a.got.filter((e) => e.event).map((e) => [e.event, e.data]);
  assert.deepEqual(ofA, [["session", { key: "s" }], ["chat-shared", { id: "2", title: "two" }]]);
  const ofB = b.got.filter((e) => e.event).map((e) => [e.event, e.data]);
  assert.deepEqual(ofB, [["read", { viewer: "b@x", thread: 3, n: 9 }], ["session", { key: "s" }], ["chat-shared", { id: "2", title: "two" }]]);
  assert.deepEqual(reads, ["summary", "sharedOf"]);
  // Ids go up on each stream, of one run of the station; what is told to everyone has one id on all streams.
  const numbers = (got: { id?: string }[]) => got.filter((e) => e.id).map((e) => Number(e.id!.split(".")[1]));
  for (const got of [a.got, b.got]) assert.deepEqual(numbers(got), [...numbers(got)].sort((x, y) => x - y));
  assert.equal(new Set([...a.got, ...b.got].filter((e) => e.id).map((e) => e.id!.split(".")[0])).size, 1);
  const sessionIds = [a, b].map((s) => s.got.find((e) => e.event === "session")!.id);
  assert.equal(sessionIds[0], sessionIds[1]);
  rows["a@x"] = [{ id: "2", title: "two" }];
  change({ type: "threadRemoved", id: 1 });
  await settle();
  assert.deepEqual(a.got.slice(-2).map((e) => [e.event, e.data]), [["thread-removed", { id: 1 }], ["chat-shared-removed", { id: "1" }]]);
  change({ type: "thread", id: 4, entries: [{ n: 1 } as any] });
  await settle();
  assert.deepEqual(b.got.filter((e) => e.event === "thread").map((e) => e.data), [{ id: 4, entries: [{ n: 1, text: "hi" }] }]);
  await a.close();
  await b.close();
  assert.equal(events.inUse(), false);
});

test("what a viewer marks is told as written to their streams alone", async () => {
  const { events, change } = setup(testClock().clock);
  const a = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  const b = reader((await events.open(viewer("b@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  await settle();
  change({ type: "pins", viewer: "a@x", session: "s", at: 5 });
  change({ type: "dismissed", viewer: "a@x", card: { thread: 3, n: 7 } });
  change({ type: "dismissed", viewer: "a@x", kept: { thread: 3, kept: false } });
  change({ type: "hidden", viewer: "a@x", thread: 3, hidden: true });
  change({ type: "muted", viewer: "a@x", thread: 3, muted: true });
  await settle();
  const told = (got: { event?: string; data?: any }[]) => got.filter((e) => e.event === "pin" || e.event === "dismiss" || e.event === "kept" || e.event === "hidden" || e.event === "muted").map((e) => [e.event, e.data]);
  assert.deepEqual(told(a.got), [["pin", { session: "s", at: 5, pinned: true, folder: null }], ["dismiss", { thread: 3, n: 7 }], ["kept", { thread: 3, kept: false }], ["hidden", { thread: 3, hidden: true }], ["muted", { thread: 3, muted: true }]]);
  assert.deepEqual(told(b.got), []);
  // What is written of a chat beside what is said in it, to those who see it.
  change({ type: "chatMark", thread: 3, session: "s", opened: { thread: 4 } });
  await settle();
  assert.deepEqual(a.got.filter((e) => e.event === "chat-mark").map((e) => e.data), [{ thread: 3, session: "s", opened: { thread: 4 } }]);
  await a.close();
  await b.close();
});

test("a stream that takes over is told first what was told to everyone after the last id its predecessor gave", async () => {
  const time = testClock();
  const { events, change } = setup(time.clock);
  const old = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  change({ type: "session", key: "s1" });
  await settle();
  const heard = old.got.find((e) => e.event === "session")!.id!;
  // Told while the new stream is asked for (it is not the station's yet): only the old one has them.
  change({ type: "thread", id: 4, entries: [{ n: 1 } as any] });
  change({ type: "read", viewer: "b@x", thread: 3, n: 9 });
  change({ type: "read", viewer: "a@x", thread: 3, n: 9 });
  await settle();
  const fresh = reader((await events.open(viewer("a@x"), "zh", false, [], [], heard)).body as AsyncIterable<Buffer>);
  await settle();
  const told = (got: typeof old.got) => got.filter((e) => e.event === "thread" || e.event === "read").map((e) => [e.id, e.event]);
  // Again, with the ids they had, and only what is this viewer's (not b@x's read).
  assert.deepEqual(told(fresh.got), told(old.got));
  assert.deepEqual(told(fresh.got).map(([, event]) => event).sort(), ["read", "thread"]);
  // From then on, as to everyone.
  change({ type: "thread", id: 5, entries: [{ n: 1 } as any] });
  await settle();
  assert.deepEqual(fresh.got.filter((e) => e.event === "thread").map((e) => e.data.id), [4, 5]);
  await old.close();
  await fresh.close();
});

test("a stream that takes over from what is not kept any more, or another run's, is told it missed it", async () => {
  const time = testClock();
  const { events, change } = setup(time.clock);
  const old = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  change({ type: "thread", id: 3, entries: [{ n: 1 } as any] });
  await settle();
  change({ type: "thread", id: 4, entries: [{ n: 1 } as any] });
  await settle();
  const [three] = old.got.filter((e) => e.event === "thread").map((e) => e.id!);
  // The last it heard (thread 4's summary to its viewer came after thread 4).
  const four = old.got.findLast((e) => e.id)!.id!;
  const told = async (since: string) => {
    const s = reader((await events.open(viewer("a@x"), "zh", false, [], [], since)).body as AsyncIterable<Buffer>);
    await settle();
    await s.close();
    return s.got.filter((e) => e.event === "thread" || e.event === "missed").map((e) => (e.event === "thread" ? e.data.id : e.event));
  };
  assert.deepEqual(await told(`${"0a0a0a0a"}.1`), ["missed"], "another run's");
  // Past KEPT_MS, more told: 3 and 4 are let go.
  await time.adjust(KEPT_MS + 1_000);
  change({ type: "thread", id: 5, entries: [{ n: 1 } as any] });
  await settle();
  change({ type: "thread", id: 6, entries: [{ n: 1 } as any] });
  await settle();
  assert.deepEqual(await told(three!), ["missed"], "4 came after it, and is not kept any more");
  // After the last let go, or later: all that came after is kept, told again.
  assert.deepEqual(await told(four!), [5, 6]);
  assert.deepEqual(await told(old.got.filter((e) => e.event === "thread").at(-2)!.id!), [6]);
  await old.close();
});

test("a stream that comes back after its link went is told what was told meanwhile and how its overview stands", async () => {
  const time = testClock();
  const { events, rows, overview, change } = setup(time.clock);
  const open = async (since?: string) => {
    const answer = await events.open(viewer("a@x"), "zh", false, [], [], since ?? null);
    return { resumed: (answer.headers as Record<string, string>)["stillfail-resumed"] === "1", ...reader(answer.body as AsyncIterable<Buffer>) };
  };
  const lost = await open();
  change({ type: "session", key: "s1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await lost.close();
  assert.equal(events.inUse(), false);
  // Nobody follows: what is told is still made and kept a while, for one coming back.
  change({ type: "thread", id: 4, entries: [{ n: 1 } as any] });
  change({ type: "processes" } as StoreChange);
  rows["a@x"] = [{ id: "1", title: "one, renamed" }, { id: "2", title: "two" }];
  overview.running = 1;
  change({ type: "session", key: "s2" });
  await settle();
  await time.adjust(60_000);
  const back = await open(heard);
  await settle();
  assert.equal(back.resumed, true);
  const told = back.got.filter((e) => e.event).map((e) => [e.event, e.event === "thread" ? e.data.id : e.event === "session" ? e.data.key : e.data]);
  assert.deepEqual(told, [
    ["thread", 4],
    ["session", "s2"],
    ["chat-shared", { id: "1", title: "one, renamed" }],
    ["chat-shared", { id: "2", title: "two" }],
    // Its overview, as it changed while none of its viewer's streams was there to be told.
    ["overview", { running: 1 }],
  ]);
  // Its overview again only as it changes.
  change({ type: "processes" } as StoreChange);
  await settle();
  assert.equal(back.got.filter((e) => e.event === "overview").length, 1);
  await back.close();
  // Past KEPT_MS with nobody: what was told is let go, and one coming back from before reads the station again.
  await time.adjust(KEPT_MS + 1_000);
  const late = await open(back.got.findLast((e) => e.id)!.id!);
  await settle();
  assert.equal(late.resumed, false);
  assert.deepEqual(late.got.filter((e) => e.event).map((e) => e.event), ["missed"]);
  await late.close();
});

test("a stream read afresh is told where the log is, so the next goes on from there though nothing was told", async () => {
  const time = testClock();
  const { events, change } = setup(time.clock);
  const open = async (since?: string) => {
    const answer = await events.open(viewer("a@x"), "zh", false, [], [], since ?? null);
    return { resumed: (answer.headers as Record<string, string>)["stillfail-resumed"] === "1", ...reader(answer.body as AsyncIterable<Buffer>) };
  };
  // Something told before it, to a stream gone since: the new one is not told it, and goes on from after it.
  const before = await open();
  change({ type: "session", key: "s1" });
  await settle();
  await before.close();
  const first = await open();
  await settle();
  const at = first.got.map((e) => /^id: ([0-9a-f]+\.\d+)\n\n$/.exec(e.raw)?.[1]).find((id) => id !== undefined);
  assert.ok(at, JSON.stringify(first.got));
  assert.deepEqual(first.got.filter((e) => e.event).map((e) => e.event), []);
  // A quiet station: nothing else came on it before its link went.
  await first.close();
  change({ type: "session", key: "s2" });
  await settle();
  const back = await open(at);
  await settle();
  assert.equal(back.resumed, true);
  // What was told after it (s2), and not what was told before it (s1).
  assert.deepEqual(back.got.filter((e) => e.event === "session").map((e) => e.data.key), ["s2"]);
  // Resumed, it is told no position of its own: what comes on it says where it is.
  assert.equal(back.got.filter((e) => /^id: [^\n]+\n\n$/.test(e.raw)).length, 0);
  await back.close();
});

test("a job's log is told now and as it grows", async () => {
  const time = testClock();
  const { events, dir } = setup(time.clock);
  writeFileSync(join(dir, "j.log"), "one\n");
  const s = reader((await events.open(viewer("a@x"), "zh", false, [], [["j", 50], ["nothing", 5]])).body as AsyncIterable<Buffer>);
  await settle();
  appendFileSync(join(dir, "j.log"), "two\n");
  // Looked at again within 5 s, its watch or not (what the watch tells is side/events.test.ts's), once.
  await time.adjust(5_000);
  await settle();
  const logs = s.got.filter((e) => e.event === "job-log").map((e) => e.data);
  assert.deepEqual(logs, [
    { id: "j", lines: 50, text: "one\n", outputAt: 7 },
    { id: "j", lines: 50, text: "one\ntwo\n", outputAt: 7 },
  ]);
  await s.close();
});

test("what the agents spent is told at most once a minute: the first change at once, the last at the end of it", async () => {
  const time = testClock();
  const { events, change } = setup(time.clock);
  const s = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  const told = () => s.got.filter((e) => e.event === "usage").length;
  change({ type: "usage", sessions: ["k"] });
  await settle();
  assert.equal(told(), 1);
  // A model call every 15 s: told again once, a minute after the first.
  for (let i = 0; i < 3; i++) {
    await time.adjust(15_000);
    change({ type: "usage", sessions: ["k"] });
    await settle();
  }
  assert.equal(told(), 1);
  await time.adjust(15_000);
  await settle();
  assert.equal(told(), 2);
  // Quiet a while: the next change is told at once.
  await time.adjust(120_000);
  change({ type: "usage", sessions: ["k"] });
  await settle();
  assert.equal(told(), 3);
  await s.close();
});

test("usage is told with when the earliest call recorded since was made, each telling kept for one who comes back", async () => {
  // A page holding the usage reads again only the days from then on (client/core-ts/src/station/usage-part.ts); read
  // whole at each telling, it was 2 to 23 s of the station's time a read on a station (2026-11-02).
  const time = testClock();
  const { events, change } = setup(time.clock);
  const s = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  const told = (got: typeof s.got) => got.filter((e) => e.event === "usage").map((e) => e.data);
  change({ type: "usage", sessions: ["k"], from: 5_000 });
  await settle();
  // In the while, the earliest of the calls said: one made before those told already.
  await time.adjust(15_000);
  change({ type: "usage", sessions: ["k"], from: 9_000 });
  change({ type: "usage", sessions: ["j"], from: 2_000 });
  await settle();
  await time.adjust(45_000);
  await settle();
  // A change that does not say when: all of it.
  await time.adjust(60_000);
  change({ type: "usage", sessions: ["k"] });
  await settle();
  assert.deepEqual(told(s.got), [{ from: 5_000 }, { from: 2_000 }, {}]);
  // One that comes back from before them is told each, not the last alone; from after the first, the others.
  const ids = s.got.filter((e) => e.event === "usage").map((e) => e.id!);
  const run = ids[0]!.split(".")[0];
  for (const [since, want] of [[`${run}.0`, [{ from: 5_000 }, { from: 2_000 }, {}]], [ids[0]!, [{ from: 2_000 }, {}]]] as const) {
    const back = reader((await events.open(viewer("a@x"), "zh", false, [], [], since)).body as AsyncIterable<Buffer>);
    await settle();
    assert.deepEqual(told(back.got), want, since);
    await back.close();
  }
  await s.close();
});

// On a station (2026-11-02 15:41 UTC) what was told of two messages just said waited 50 s and 31 s: each was read back first,
// in line behind other reads. What is said is told as the store wrote it.
test("what is said in a thread is told at once, though no read is ever answered", async () => {
  const { events, change, readers } = setup(testClock().clock);
  const a = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  readers.read = () => new Promise(() => {});
  change({ type: "thread", id: 4, entries: [{ n: 7 } as any] });
  change({ type: "letters", id: 4, letters: [{ n: 2 } as any] });
  await settle();
  assert.deepEqual(a.got.filter((e) => e.event === "thread" || e.event === "letters").map((e) => [e.event, e.data]), [
    ["thread", { id: 4, entries: [{ n: 7, text: "hi" }] }],
    ["letters", { id: 4, letters: [{ n: 2, text: "hi" }] }],
  ]);
  await a.close();
});

test("only what is told again has an id: a stream's ids are the log from where it was asked, in order", async () => {
  // A client asks the next stream for what came after the last id it heard. A session's steps, numbered as the latest
  // and told before what was missed, left a client whose stream went in between with the latest id and nothing of
  // what it missed.
  const { events, change } = setup(testClock().clock);
  const first = reader((await events.open(viewer("a@x"), "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  change({ type: "session", key: "s1" });
  await settle();
  const heard = first.got.findLast((e) => e.id)!.id!;
  await first.close();
  for (const id of [4, 5, 6]) change({ type: "thread", id, entries: [{ n: 1 } as any] });
  await settle();
  // A session followed says its steps as the stream opens.
  events.follow({ live: (_key, _from, _last, send) => (send({ type: "steps", steps: [] }), () => {}) });
  const back = reader((await events.open(viewer("a@x"), "zh", false, [["k", 0, null]], [], heard)).body as AsyncIterable<Buffer>);
  await settle();
  // What is its own has no id, whenever it comes: nothing goes on from it.
  assert.equal(back.got.filter((e) => e.event === "live").length, 1);
  assert.equal(back.got.find((e) => e.event === "live")!.id, undefined);
  change({ type: "thread", id: 7, entries: [{ n: 1 } as any] });
  await settle();
  // With an id: what was told after `heard`, then what is told from now, each number above the one before.
  const logged = back.got.filter((e) => e.id);
  assert.deepEqual(logged.filter((e) => e.event === "thread").map((e) => e.data.id), [4, 5, 6, 7]);
  const ns = logged.map((e) => Number(e.id!.split(".")[1]));
  assert.ok(ns.every((n, i) => n > Number(heard.split(".")[1]) && (i === 0 || n > ns[i - 1]!)), `${heard}: ${ns}`);
  await back.close();
});

test("what says a thing whole is kept as it was last told only", async () => {
  const { events, overview, change } = setup(testClock().clock);
  const first = reader((await events.open(viewer("a@x"), "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  change({ type: "session", key: "s1" });
  await settle();
  const heard = first.got.findLast((e) => e.id)!.id!;
  // While it is away (another of its viewer's follows on): a session and the overview change again and again, a thread
  // is said in twice.
  const other = reader((await events.open(viewer("a@x"), "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  await first.close();
  for (let i = 1; i <= 5; i++) {
    overview.running = i;
    events.overviewChanged();
    change({ type: "session", key: "s2" });
    if (i % 2 === 1) change({ type: "thread", id: 4, entries: [{ n: i } as any] });
    await settle();
  }
  assert.equal(toldOverviews(other.got).length, 5, "one following hears each as it is told");
  const back = reader((await events.open(viewer("a@x"), "zh", false, [], [], heard)).body as AsyncIterable<Buffer>);
  await settle();
  const count = (name: string) => back.got.filter((e) => e.event === name).length;
  // Every thing said in a thread (each adds to it); the session and the overview once, as they were last told.
  assert.deepEqual([count("thread"), count("session"), count("overview")], [3, 1, 1]);
  assert.deepEqual(toldOverviews(back.got)[0]!.data, { running: 5 });
  await back.close();
  await other.close();
});

test("a stream that follows the sessions at work is told what each its viewer sees does, from where it stood, naming none; what is done meanwhile after it", async () => {
  const { events } = setup(testClock().clock);
  const seen: Record<string, string> = { k: "a@x", other: "b@x" };
  const named: string[] = [];
  events.follow({
    held: () => ["k", "other"],
    // (asked of the sessions' program: answered later)
    heldNow: async (keys) => Object.fromEntries(keys.map((key) => [key, [{ type: "timeline", start: key === "k" ? 7 : 2, entries: [], usage: null }, { type: "steps", steps: [], phase: null }]])),
    // A client that does not know yet names the sessions too: they are not followed by name then.
    live: (key) => (named.push(key), () => {}),
  });
  // Only the viewer's sessions.
  (events as any).deps.seen = (v: any, of: any) => !("session" in of) || seen[of.session] === v.email;
  const answer = await events.open(viewer("a@x"), "zh", false, [["k", 0, 200]], [], null, true, [], true);
  assert.equal(answer.headers?.["stillfail-follows"], "running");
  assert.equal(answer.headers?.["stillfail-live-rates"], "1");
  // (done before it was told how it is now: told after that)
  events.heldTold("k", { type: "rate", tokensPerSecond: 3 });
  const a = reader(answer.body as AsyncIterable<Buffer>);
  const old = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  await settle();
  assert.deepEqual(named, [], "nothing followed by name");
  const live = () => a.got.filter((e) => e.event === "live").map((e) => [e.data.key, e.data.type, e.data.start ?? null]);
  // As it is now: where its transcript ends, nothing of it; its steps; then what it did meanwhile.
  assert.deepEqual(live().slice(0, 3), [["k", "timeline", 7], ["k", "steps", null], ["k", "rate", null]]);
  a.got.splice(a.got.findIndex((e) => e.event === "live" && e.data.type === "rate"), 1);
  // From now on, what it does as it does it; the other viewer's not at all; a stream from before not at all.
  events.heldTold("k", { type: "timeline", start: 7, entries: [{ text: "new" }] });
  events.heldTold("other", { type: "timeline", start: 2, entries: [{ text: "theirs" }] });
  await settle();
  assert.deepEqual(live().slice(2), [["k", "timeline", 7]]);
  assert.equal(old.got.filter((e) => e.event === "live").length, 0);
  await a.close();
  await old.close();
});

test("a stream from before asked nothing new: the sessions it names, as before", async () => {
  const { events } = setup(testClock().clock);
  const named: [string, number][] = [];
  events.follow({ held: () => ["k"], heldNow: async () => ({}), live: (key, from) => (named.push([key, from]), () => {}) });
  const answer = await events.open(viewer("a@x"), "zh", false, [["k", 3, 200]], []);
  assert.equal(answer.headers?.["stillfail-follows"], undefined);
  await settle();
  assert.deepEqual(named, [["k", 3]]);
  reader(answer.body as AsyncIterable<Buffer>).close();
});

test("a named live stream only receives a delayed result while its viewer can still see the session", async () => {
  const { events } = setup(testClock().clock);
  let visible = true;
  let exists = true;
  let send: (message: unknown) => void = () => {};
  (events as any).deps.seen = () => visible;
  (events as any).deps.sessionExists = () => exists;
  events.follow({ live: (_key, _from, _last, tell) => { send = tell; return () => {}; } });
  const stream = reader((await events.open(viewer("a@x"), "zh", false, [["k", 0, null]], [])).body as AsyncIterable<Buffer>);
  try {
    send({ type: "timeline", entries: [{ text: "visible" }] });
    visible = false;
    send({ type: "timeline", entries: [{ text: "hidden" }] });
    visible = true;
    send({ type: "timeline", entries: [{ text: "visible again" }] });
    exists = false;
    send({ type: "timeline", entries: [{ text: "deleted" }] });
    await settle();
    assert.deepEqual(stream.got.filter((e) => e.event === "live").map((e) => e.data.entries[0].text), ["visible", "visible again"]);
  } finally { await stream.close(); }
});

test("the sidebar's rows are made from the shared list and what is told: no per-viewer sidebar read", async () => {
  // Every change read every row it could touch again for every viewer: 3 to 5 s each on a station short of memory (2026-11-03).
  const { events, change, reads } = setup(testClock().clock);
  const theirs = reader((await events.open(viewer("a@x"), "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  await settle();
  assert.deepEqual(reads, ["sharedOf"], "shared baseline read once on open");
  change({ type: "thread", id: 4, entries: [{ n: 1 } as any] });
  change({ type: "session", key: "s1" });
  change({ type: "read", viewer: "a@x", thread: 4, n: 1 });
  change({ type: "pins", viewer: "a@x", session: "s1", at: 5 });
  change({ type: "dismissed", viewer: "a@x", card: { thread: 4, n: 1 } });
  await settle();
  assert.deepEqual(reads, ["sharedOf", "summary", "sharedOf"], "only the session summary and shared chat list");
  assert.deepEqual(theirs.got.filter((e) => e.event === "pin").map((e) => e.data), [{ session: "s1", at: 5, pinned: true, folder: null }], "what it makes them of, told");
  // Nor what changes which rows there are (a chat's sessions, a chat gone): told that, it reads what it needs itself.
  change({ type: "thread", id: 4, entries: [] });
  change({ type: "threadRemoved", id: 5 });
  await settle();
  assert.deepEqual(reads, ["sharedOf", "summary", "sharedOf", "sharedOf"]);
  assert.deepEqual(theirs.got.filter((e) => e.event === "chat-changed" || e.event === "thread-removed").map((e) => [e.event, e.data]), [["chat-changed", { thread: 4 }], ["thread-removed", { id: 5 }]]);
  // Come back where it left off: resumed.
  const id = theirs.got.at(-1)!.id!;
  const back = await events.open(viewer("a@x"), "zh", false, [], [], id);
  assert.equal((back.headers as Record<string, string>)["stillfail-resumed"], "1");
  reader(back.body as AsyncIterable<Buffer>).close();
  await theirs.close();
});

test("a stream that comes back to the next station process is resumed there, as the one before would have resumed it", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  const lost = await opened(before.events);
  before.change({ type: "processes" } as StoreChange);
  before.change({ type: "session", key: "s1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  // An update: the next process is up before this one stops, and waits for it to be gone.
  const gone = Promise.withResolvers<void>();
  const after = setup(time.clock, { file, previous: previous(gone.promise) }, before);
  // Its streams cut as it stops; what it tells until it hands over is kept all the same, whoever it is for.
  await lost.close();
  before.change({ type: "thread", id: 4, entries: [{ n: 1 } as any] });
  await settle();
  before.change({ type: "read", viewer: "a@x", thread: 3, n: 9 });
  before.change({ type: "read", viewer: "b@x", thread: 3, n: 9 });
  before.rows["a@x"] = [{ id: "1", title: "one" }, { id: "2", title: "two" }];
  before.change({ type: "session", key: "s2" });
  await settle();
  await before.events.handOver();
  before.change({ type: "session", key: "s9" });
  await settle();
  assert.ok(existsSync(file));
  // Its client comes back to the next one before the old one is gone: answered once it is, from what it handed over.
  const asked = opened(after.events, heard);
  let answered = false;
  void asked.then(() => (answered = true));
  await settle();
  assert.equal(answered, false);
  gone.resolve();
  const back = await asked;
  await settle();
  assert.equal(back.resumed, true);
  assert.equal(existsSync(file), false);
  const told = back.got.filter((e) => e.event).map((e) => [e.event, e.event === "thread" ? e.data.id : e.event === "session" ? e.data.key : e.data]);
  // What came after `since` and is its viewer's (not b@x's read, nothing told once handed over); the overview as it
  // was: not told again.
  assert.deepEqual(told, [
    ["thread", 4],
    ["read", { viewer: "a@x", thread: 3, n: 9 }],
    ["session", "s2"],
    ["chat-shared", { id: "2", title: "two" }],
  ]);
  // And on from there: the same run, numbered on.
  after.change({ type: "session", key: "s3" });
  await settle();
  const ids = back.got.filter((e) => e.id).map((e) => e.id!.split("."));
  assert.deepEqual(back.got.filter((e) => e.event === "session").map((e) => e.data.key), ["s2", "s3"]);
  assert.ok(ids.every(([run, n], i) => run === heard.split(".")[0] && Number(n) > Number(heard.split(".")[1]) && (i === 0 || Number(n) > Number(ids[i - 1]![1]))), JSON.stringify(ids));
  await back.close();
});

test("what the next process tells before its streams come back is kept for them, as while nobody follows", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  const lost = await opened(before.events);
  before.change({ type: "session", key: "s1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await lost.close();
  await before.events.handOver();
  // The next one takes up the sessions: what they do is told with nobody following yet, a thread's entries read as
  // the one who followed last has them.
  const after = setup(time.clock, { file, previous: previous() }, before);
  await settle();
  after.change({ type: "thread", id: 5, entries: [{ n: 1 } as any] });
  after.change({ type: "session", key: "s3" });
  await settle();
  await time.adjust(60_000);
  const back = await opened(after.events, heard);
  await settle();
  assert.equal(back.resumed, true);
  const told = back.got.filter((e) => e.event && e.event !== "overview").map((e) => [e.event, e.event === "thread" ? e.data.id : e.event === "session" ? e.data.key : e.data]);
  assert.deepEqual(told, [["thread", 5], ["session", "s3"]]);
  await back.close();
});

test("a stream that comes back to a process that took up nothing to go on from is told it missed it", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  /// A process whose stream was cut, stopped: handing over or not (a crash). The last id its stream heard.
  const stopped = async (hands: boolean) => {
    const before = setup(time.clock, { file, previous: previous() });
    const lost = await opened(before.events);
    before.change({ type: "processes" } as StoreChange);
    before.change({ type: "session", key: "s1" });
    await settle();
    await lost.close();
    if (hands) await before.events.handOver();
    return lost.got.findLast((e) => e.id)!.id!;
  };
  /// Its stream back at the next process: whether it was resumed, and the events it is told.
  const back = async (since: string) => {
    const after = setup(time.clock, { file, previous: previous() });
    const s = await opened(after.events, since);
    await settle();
    await s.close();
    return [s.resumed, s.got.filter((e) => e.event).map((e) => e.event)];
  };
  // Handed over: resumed, with nothing to tell.
  assert.deepEqual(await back(await stopped(true)), [true, []]);
  // A crash: nothing handed over.
  assert.deepEqual(await back(await stopped(false)), [false, ["missed"]]);
  // Handed over longer than KEPT_MS before the next process came: not taken up, and gone.
  const old = await stopped(true);
  await time.adjust(KEPT_MS + 1_000);
  assert.deepEqual(await back(old), [false, ["missed"]]);
  assert.equal(existsSync(file), false);
  // What does not read (cut short): not taken up, and gone.
  const cut = await stopped(true);
  writeFileSync(file, readFileSync(file, "utf8").slice(0, 100));
  assert.deepEqual(await back(cut), [false, ["missed"]]);
  assert.equal(existsSync(file), false);
  // Nobody followed for longer than KEPT_MS: nothing is handed over.
  const quiet = setup(time.clock, { file, previous: previous() });
  await (await opened(quiet.events)).close();
  await time.adjust(KEPT_MS + 1_000);
  await quiet.events.handOver();
  assert.equal(existsSync(file), false);
});

test("what the next process is to tell before it goes on from the one before is told after what that one told, numbered on", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  const lost = await opened(before.events);
  before.change({ type: "session", key: "s1" });
  await settle();
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await lost.close();
  // The next one is up while the one before stops (a device may reach it first): what it is to tell meanwhile waits.
  const gone = Promise.withResolvers<void>();
  const after = setup(time.clock, { file, previous: previous(gone.promise) }, before);
  after.change({ type: "read", viewer: "a@x", thread: 3, n: 9 });
  after.change({ type: "read", viewer: "b@x", thread: 3, n: 9 });
  after.events.tell("vault-plain", { id: "p1" }, "vault-plain\0p1", { workspace: "w", email: "a@x" });
  after.change({ type: "thread", id: 5, entries: [{ n: 1 } as any] });
  after.change({ type: "session", key: "s2" });
  await settle();
  before.change({ type: "session", key: "s3" });
  await settle();
  await before.events.handOver();
  gone.resolve();
  const back = await opened(after.events, heard);
  await settle();
  assert.equal(back.resumed, true);
  // All of it, the one before's first, and only what is a@x's (not b@x's read); a thread's entries read as a@x has them.
  const told = back.got.filter((e) => e.event && e.event !== "overview").map((e) => [e.event, e.event === "thread" ? e.data.id : e.event === "session" ? e.data.key : e.data]);
  assert.deepEqual(told, [
    ["session", "s3"],
    ["read", { viewer: "a@x", thread: 3, n: 9 }],
    ["vault-plain", { id: "p1" }],
    ["thread", 5],
    ["session", "s2"],
  ]);
  // The same run, numbered on from the last the one before told.
  const [run, n] = heard.split(".");
  const ids = back.got.filter((e) => e.id).map((e) => e.id!.split("."));
  assert.ok(ids.every(([r, m], i) => r === run && Number(m) > Number(n) && (i === 0 || Number(m) > Number(ids[i - 1]![1]))), JSON.stringify(ids));
  await back.close();
});

test("what is handed over is gone on from only by the process that waited for the one that handed it over", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  // Another process's pid (every one of a test is this process).
  const other = process.pid + 1;
  /// A process whose stream was cut, slow to stop: the last id its stream heard, and its handing over.
  const slow = async () => {
    const before = setup(time.clock, { file, previous: previous() });
    const lost = await opened(before.events);
    before.change({ type: "processes" } as StoreChange);
    before.change({ type: "session", key: "s1" });
    await settle();
    await lost.close();
    return { heard: lost.got.findLast((e) => e.id)!.id!, before };
  };
  /// The next process, waiting for `pid`: whether a@x's stream from `since` is resumed there, and the events it is told.
  const back = async (since: string, pid: number | null) => {
    const after = setup(time.clock, { file, previous: { pid, gone: Promise.resolve() } });
    const s = await opened(after.events, since);
    await settle();
    await s.close();
    return [s.resumed, s.got.filter((e) => e.event).map((e) => e.event)];
  };
  // The next one waited for it in vain (40 s), found nothing, and went on with a run of its own; then it hands over.
  let a = await slow();
  let b = setup(time.clock, { file, previous: previous() });
  await settle();
  await a.before.events.handOver();
  assert.ok(existsSync(file));
  // That one stops with nothing to hand over (nobody followed it): what is there goes with it.
  await b.events.handOver();
  assert.equal(existsSync(file), false);
  // Or it crashes: the one after it waits for it (run/hub.json names it), and does not go on from what is there.
  a = await slow();
  b = setup(time.clock, { file, previous: previous() });
  await settle();
  await a.before.events.handOver();
  assert.deepEqual(await back(a.heard, other), [false, ["missed"]]);
  assert.equal(existsSync(file), false);
  // Stopped before the next one started (none holds the station then): gone on from.
  a = await slow();
  await a.before.events.handOver();
  assert.deepEqual(await back(a.heard, null), [true, []]);
});

test("what is handed over that can be neither read nor removed fails no stream, waited on or not", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  mkdirSync(file, { recursive: true });
  const unhandled: unknown[] = [];
  const heard = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", heard);
  try {
    // Nobody waits on its taking up.
    setup(time.clock, { file, previous: previous() });
    await settle();
    // A stream does: answered, told it missed what was before.
    const after = setup(time.clock, { file, previous: previous() });
    const s = await opened(after.events, "1f2e3d4c.3");
    await settle();
    assert.equal(s.resumed, false);
    assert.deepEqual(s.got.filter((e) => e.event).map((e) => e.event), ["missed"]);
    await s.close();
  } finally {
    process.off("unhandledRejection", heard);
  }
  assert.deepEqual(unhandled, []);
});

test("a vault's records are told to its members as they are as each is told, again too", async () => {
  const time = testClock();
  const members = new Set(["a@x"]);
  const { events } = setup(time.clock);
  events.follow({ inVault: (viewer, vault) => vault === "v1" && members.has(viewer.sub) });
  /// a@x's and b@x's streams, each from its `since`.
  const streams = async (since: string[]) => {
    const both = await Promise.all(["a@x", "b@x"].map(async (who, i) => reader((await events.open(viewer(who), "zh", false, [], [], since[i] ?? null)).body as AsyncIterable<Buffer>)));
    await settle();
    return both;
  };
  const first = await streams([]);
  const at = first.map((s) => s.got.map((e) => /^id: ([0-9a-f]+\.\d+)\n\n$/.exec(e.raw)?.[1]).find((id) => id !== undefined)!);
  events.tell("vault-request", { id: "r1" }, "vault-request\0r1", { workspace: "w", vault: "v1" });
  await settle();
  const told = (s: (typeof first)[number]) => s.got.filter((e) => e.event === "vault-request").map((e) => e.data.id);
  assert.deepEqual(first.map(told), [["r1"], []]);
  for (const s of first) await s.close();
  // a@x left the vault and b@x came in: what their streams are told again is as the vault's members are now.
  members.delete("a@x");
  members.add("b@x");
  const again = await streams(at);
  assert.deepEqual(again.map(told), [[], ["r1"]]);
  for (const s of again) await s.close();
});

test("a session's summary read before its messages were taken is not told after the station told they were", async () => {
  // Its agent took a message (`session-pending`, told at once) while the summary a change before asked for was still
  // being read: told after it, that summary had the message waiting again and the turn before, and a device stood the
  // agent back in the queue, its activity in the chat gone until the next summary came (2026-11-09).
  const { events, readers, change } = setup(testClock().clock);
  const a = reader((await events.open(viewer("a@x"), "zh", false, [], [])).body as AsyncIterable<Buffer>);
  await settle();
  const read = readers.read;
  let pending = 1;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  let first = true;
  readers.read = async (op: string, args: any) => {
    if (op !== "summary") return read(op, args);
    const snapshot = pending;
    if (first) {
      first = false;
      await held;
    }
    return JSON.stringify({ key: args.key, pending: snapshot });
  };
  change({ type: "session", key: "s" });
  await settle();
  pending = 0;
  change({ type: "session", key: "s", pending: 0 });
  release();
  await settle();
  const told = a.got.filter((e) => e.event === "session" || e.event === "session-pending").map((e) => [e.event, e.data.pending]);
  assert.deepEqual(told, [["session-pending", 0], ["session", 0]]);
  await a.close();
});

test("a chat handed to another station is told to a stream cut before and resumed after, only to its workspace's", async () => {
  const { events, change } = setup(testClock().clock);
  const before = await opened(events);
  change({ type: "session", key: "1" });
  await settle();
  const heard = before.got.findLast((e) => e.id)!.id!;
  await before.close();
  // Handed over while no stream of a@x's was open: one of another workspace's, open then, is not told.
  const answer = await events.open({ ...viewer("b@x"), workspace: "other", home: false }, "zh", false, [], [], null);
  const other = reader(answer.body as AsyncIterable<Buffer>);
  change({ type: "moved", key: "1", station: "b", ws: "w", thread: 7, there: 3 });
  await settle();
  const back = await opened(events, heard);
  await settle();
  assert.equal(back.resumed, true);
  const moved = back.got.filter((e) => e.event === "chat-moved");
  assert.deepEqual(moved.map((e) => e.data), [{ session: "1", station: "b", thread: 7, there: 3 }]);
  assert.ok(!other.got.some((e) => e.event === "chat-moved"));
  await back.close();
  await other.close();
});

test("a host sample that fails is no rejection, as a stream joins or on the beat after", async () => {
  const time = testClock();
  let asked = 0;
  const { events } = setup(time.clock, undefined, undefined, () => (asked++, Promise.reject(new Error("spawn UNKNOWN"))));
  const unhandled: unknown[] = [];
  const heard = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", heard);
  try {
    const s = reader((await events.open(viewer("a@x"), "zh", true, [], [])).body as AsyncIterable<Buffer>);
    await settle();
    await time.adjust(10_000);
    await settle();
    assert.equal(asked, 2, "asked as it joined and on the beat");
    assert.equal(s.got.filter((e) => e.event === "host").length, 0);
    await s.close();
  } finally {
    process.off("unhandledRejection", heard);
  }
  assert.deepEqual(unhandled, []);
});

test("spare rates forget a released key even when it restarts before another stream opens", async () => {
  const { events } = setup(testClock().clock);
  events.follow({ held: () => ["A", "B"], heldNow: async () => ({}) });
  events.heldTold("A", { type: "rate", tokensPerSecond: 10 });
  events.heldTold("B", { type: "rate", tokensPerSecond: 20 });
  events.heldChanged(["B"]);
  events.heldChanged(["A", "B"]);
  const answer = await events.open(viewer("lin@example.com"), "zh", false, [], [], null, true, [], true, [], { rates: true });
  const stream = reader(answer.body as AsyncIterable<Buffer>);
  await settle();
  assert.deepEqual(stream.got.filter(e => e.event === "live").map(e => e.data), [
    { key: "B", type: "rate", tokensPerSecond: 20 },
  ]);
  await stream.close();
});

test("spare rates recheck visibility and never duplicate rates for open sessions", async () => {
  const { events } = setup(testClock().clock);
  let hidden = "B";
  (events as any).deps.seen = (_viewer: unknown, target: { session?: string }) => target.session !== hidden;
  events.follow({ held: () => ["A", "B"], heldNow: async () => ({ A: [{ type: "steps", steps: [] }] }) });
  events.heldTold("B", { type: "rate", tokensPerSecond: 10 });
  const answer = await events.open(viewer("lin@example.com"), "zh", false, [], [], null, true, [], true, ["A"], { rates: true });
  const stream = reader(answer.body as AsyncIterable<Buffer>);
  await settle();
  events.heldTold("A", { type: "rate", tokensPerSecond: 20 });
  events.heldTold("B", { type: "rate", tokensPerSecond: 30 });
  hidden = "A";
  events.heldTold("A", { type: "clear" });
  events.heldTold("B", { type: "rate", tokensPerSecond: 40 });
  await settle();
  assert.deepEqual(stream.got.filter(e => e.event === "live").map(e => e.data), [
    { key: "A", type: "steps", steps: [] },
    { key: "A", type: "rate", tokensPerSecond: 20 },
    { key: "B", type: "rate", tokensPerSecond: 40 },
  ]);
  await stream.close();
});

test("spare=1 filters live snapshots and heldTold events to open sessions, sets stillfail-spared, and cuts live traffic", async () => {
  const { events } = setup(testClock().clock);
  const keys = ["A", "B", "C", "D", "E"];
  const heldNowAsked: string[][] = [];
  events.follow({
    held: () => keys,
    heldNow: async (asked) => {
      heldNowAsked.push([...asked]);
      return Object.fromEntries(asked.map((key) => [key, [{ type: "timeline", start: 10, entries: [], usage: null }, { type: "steps", steps: [], phase: null }, { type: "rate", tokensPerSecond: key === "B" ? 12 : 0 }]]));
    },
  });
  events.heldTold("B", { type: "rate", tokensPerSecond: 12 });
  const rates = await events.open(viewer("lin@example.com"), "zh", false, [], [], null, true, [], true, [], { rates: true });
  assert.equal(rates.headers["stillfail-spare-rates"], "1");
  const spareA = await events.open(viewer("lin@example.com"), "zh", false, [], [], null, true, [], true, ["A"]);
  const spareNone = await events.open(viewer("lin@example.com"), "zh", false, [], [], null, true, [], true, []);
  const full = await events.open(viewer("lin@example.com"), "zh", false, [], [], null, true, [], true, null);
  assert.equal(spareA.headers?.["stillfail-spared"], "1");
  assert.equal(spareNone.headers?.["stillfail-spared"], "1");
  assert.equal(full.headers?.["stillfail-spared"], undefined);

  const rawBytes = (body: AsyncIterable<Buffer>) => {
    let bytes = 0;
    const got: { event: string; data: any }[] = [];
    const it = body[Symbol.asyncIterator]();
    let buf = "";
    const loop = (async () => {
      for (;;) {
        const next = await it.next();
        if (next.done) break;
        bytes += next.value.length;
        buf += next.value.toString("utf8");
        for (let at = buf.indexOf("\n\n"); at >= 0; at = buf.indexOf("\n\n")) {
          const block = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const ev = /^event:\s*(.+)$/m.exec(block)?.[1];
          const data = /^data:\s*(.+)$/m.exec(block)?.[1];
          if (ev && data) got.push({ event: ev, data: JSON.parse(data) });
        }
      }
    })();
    return { got, bytes: () => bytes, close: async () => { await it.return?.(); await loop; } };
  };

  const rRates = rawBytes(rates.body as AsyncIterable<Buffer>);
  const rA = rawBytes(spareA.body as AsyncIterable<Buffer>);
  const rNone = rawBytes(spareNone.body as AsyncIterable<Buffer>);
  const rFull = rawBytes(full.body as AsyncIterable<Buffer>);
  await settle();

  // heldNow snapshot only requested for A on spareA, none on spareNone, all 5 on full
  assert.deepEqual(heldNowAsked, [["A"], keys]);

  // Same workload across all 5 running sessions (20 steps each)
  for (let i = 0; i < 20; i++) {
    for (const k of keys) {
      events.heldTold(k, {
        type: "timeline",
        start: 10 + i,
        entries: [{ kind: "tool", name: "read_file", summary: `step ${i} of session ${k} with payload` }],
        usage: { input: 1000 + i, output: 200 + i },
      });
    }
  }
  await settle();

  const liveA = rA.got.filter((e) => e.event === "live");
  const liveNone = rNone.got.filter((e) => e.event === "live");
  const liveFull = rFull.got.filter((e) => e.event === "live");

  // (a) spare=1&open=A: only A's live events (3 snapshot + 20 timeline = 23), 0 from B..E
  assert.ok(liveA.every((e) => e.data.key === "A"));
  assert.equal(liveA.length, 23);
  assert.equal(liveA.filter((e) => e.data.key !== "A").length, 0);
  // (b) spare=1 with no open: 0 live events
  assert.equal(liveNone.length, 0);
  // (c) without spare: all 5 sessions (5*3 snapshot + 5*20 timeline = 115)
  assert.equal(liveFull.length, 115);
  events.heldTold("B", { type: "rate", tokensPerSecond: 30 });
  events.heldTold("B", { type: "clear" });
  await settle();
  assert.deepEqual(rRates.got.filter(e => e.event === "live").map(e => e.data), [
    { type: "rate", tokensPerSecond: 12, key: "B" },
    { type: "rate", tokensPerSecond: 30, key: "B" },
    { type: "clear", key: "B" },
  ]);
  assert.ok(rRates.bytes() < rFull.bytes() / 10);
  console.log({ full: rFull.bytes(), rates: rRates.bytes() });
  await rRates.close();

  console.log(`[spare-live stats] full: ${liveFull.length} live events, ${rFull.bytes()} bytes | spare(open=A): ${liveA.length} live events, ${rA.bytes()} bytes | spare(no open): ${liveNone.length} live events, ${rNone.bytes()} bytes`);

  await rA.close();
  await rNone.close();
  await rFull.close();
});

test("events route parses spare=1 and repeated open=<key> (deduped, filtered, capped at 16, only with running=1)", async () => {
  const { routes } = await import("../src/api/routes/events.ts");
  const calls: { running: boolean; spare: string[] | null }[] = [];
  const open = async (_v: any, _l: any, _h: any, _live: any, _logs: any, _s: any, _b: any, _lo: any, running: boolean, spare: string[] | null) => {
    calls.push({ running, spare });
    return { status: 200, headers: {}, body: "" };
  };
  const existing = new Set(Array.from({ length: 20 }, (_, i) => `s${i}`));
  const [route] = routes({ events: { open } as any, sessionExists: (k: string) => existing.has(k) } as any);
  const ask = (query: [string, string][]) => route!.handle({ viewer: viewer("a@x"), lang: "zh", query } as any, [] as any);

  await ask([["running", "1"], ["spare", "1"], ["open", "s1"], ["open", "s1"], ["open", "missing"], ...Array.from({ length: 20 }, (_, i): [string, string] => ["open", `s${i}`])]);
  await ask([["spare", "1"], ["open", "s1"]]);
  await ask([["running", "1"]]);
  await ask([["running", "1"], ["spare", "1"]]);

  assert.equal(calls[0]!.running, true);
  assert.equal(calls[0]!.spare?.length, 16);
  assert.equal(new Set(calls[0]!.spare).size, 16);
  assert.ok(!calls[0]!.spare!.includes("missing"));
  assert.deepEqual(calls[1], { running: false, spare: null });
  assert.deepEqual(calls[2], { running: true, spare: null });
  assert.deepEqual(calls[3], { running: true, spare: [] });
});

test("a stream that comes back has its own viewer's overview made again, not every viewer's", async () => {
  const { events, change } = setup(testClock().clock);
  const made: string[] = [];
  events.follow({ overview: async (v) => (made.push(v.email), { running: 0 }) });
  const other = await events.open(viewer("b@x"), "zh", false, [], [], null);
  const otherStream = reader(other.body as AsyncIterable<Buffer>);
  const first = await opened(events);
  change({ type: "session", key: "1" });
  await settle();
  const heard = first.got.findLast((e) => e.id)!.id!;
  await first.close();
  made.length = 0;
  const back = await opened(events, heard);
  await settle();
  assert.equal(back.resumed, true);
  assert.deepEqual(made, ["a@x"]);
  await back.close();
  await otherStream.close();
});

test("what is told to every stream looks up the session or thread it names once, and a live step is made once", async () => {
  const { events, change } = setup(testClock().clock);
  events.follow({ held: () => [], heldNow: async () => ({}) });
  const looked: string[] = [];
  // Session k is a@x's and c@x's to see, not b@x's.
  (events as any).deps.seer = (of: any) => (looked.push(JSON.stringify(of)), (v: any) => v.email !== "b@x");
  const streams = await Promise.all(["a@x", "b@x", "c@x"].map(async (who) => reader((await events.open(viewer(who), "zh", false, [], [], null, true, [], true)).body as AsyncIterable<Buffer>)));
  await settle();
  looked.length = 0;
  events.heldTold("k", { type: "rate", tokensPerSecond: 3 });
  change({ type: "thread", id: 9, entries: [] });
  await settle();
  assert.deepEqual(looked, [JSON.stringify({ session: "k" }), JSON.stringify({ thread: 9 })]);
  const told = streams.map((s) => s.got.filter((e) => e.event === "live").map((e) => e.raw));
  assert.deepEqual(told[1], []);
  assert.equal(told[0]!.length, 1);
  assert.deepEqual(told[2], told[0]);
  assert.deepEqual(JSON.parse(/data: (.*)\n/.exec(told[0]![0]!)![1]!), { type: "rate", tokensPerSecond: 3, key: "k" });
  assert.deepEqual(streams.map((s) => s.got.some((e) => e.event === "chat-changed")), [true, false, true]);
  await Promise.all(streams.map((s) => s.close()));
});

test("background overview changes coalesce into one trailing push and volatile telemetry drift is ignored", async () => {
  const time = testClock();
  const { events, change } = setup(time.clock);
  let state = {
    counts: { running: 1 },
    disk: { freeBytes: 50_000_000_000, totalBytes: 100_000_000_000 },
    processes: [{ pid: 1, rssMb: 100 }],
    machine: { uptime: 10, loadavg: [1, 1, 1] },
  };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = await opened(events);

  // First background change fires immediately.
  change({ type: "processes" } as StoreChange);
  await settle();
  assert.equal(toldOverviews(stream.got).length, 1);

  // Burst of background changes within 10 s coalesces into a single trailing overview after the window.
  for (let i = 2; i <= 5; i++) {
    state.processes[0]!.pid = i;
    events.overviewSoon();
    await settle();
  }
  assert.equal(toldOverviews(stream.got).length, 1, "burst held back until window ends");
  await time.adjust(10_000);
  await settle();
  const afterBurst = toldOverviews(stream.got);
  assert.equal(afterBurst.length, 2, "one trailing overview after burst");
  assert.equal(afterBurst[1]!.data.processes[0].pid, 5);

  // Jitter in ample disk freeBytes, process rssMb, and machine telemetry does not emit another overview.
  state.disk.freeBytes -= 4_096_000;
  state.processes[0]!.rssMb = 142;
  state.machine.uptime = 999;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, 2, "volatile telemetry drift suppressed");

  // Crossing into and out of the 10 GiB low-disk threshold on a 100 GiB disk emits both ways.
  const GiB = 1024 ** 3;
  state.disk = { freeBytes: 20 * GiB, totalBytes: 100 * GiB };
  events.overviewChanged();
  await settle();
  const beforeWarn100 = toldOverviews(stream.got).length;
  state.disk = { freeBytes: 8 * GiB, totalBytes: 100 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, beforeWarn100 + 1, "100 GiB disk entering <= 10 GiB warning emits");
  state.disk = { freeBytes: 20 * GiB, totalBytes: 100 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, beforeWarn100 + 2, "100 GiB disk leaving warning emits");

  // Crossing into and out of the 10% low-disk threshold on a 1000 GiB disk emits both ways.
  state.disk = { freeBytes: 120 * GiB, totalBytes: 1000 * GiB };
  events.overviewChanged();
  await settle();
  const beforeWarn1000 = toldOverviews(stream.got).length;
  state.disk = { freeBytes: 80 * GiB, totalBytes: 1000 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, beforeWarn1000 + 1, "1000 GiB disk entering <= 10% warning emits");
  state.disk = { freeBytes: 120 * GiB, totalBytes: 1000 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, beforeWarn1000 + 2, "1000 GiB disk leaving warning emits");

  await stream.close();
});

test("large low-percent disk jitter and routine healthy copies ticks do not trigger overview pushes", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  let state: Record<string, any> = {
    counts: { running: 2 },
    disk: { freeBytes: 94 * GiB, totalBytes: 1858 * GiB },
    copies: {
      mode: "auto",
      to: 1000,
      chats: 42,
      formerly: [],
      keepers: [
        { id: "k1", name: "mini", at: 1_795_520_000_000, to: 1000, status: "ok", error: null },
      ],
      backup: {
        s3: [{ id: "s3-1", at: 1_795_520_000_000, to: 1000, error: null }],
      },
    },
  };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = await opened(events);

  events.overviewChanged();
  await settle();
  let base = toldOverviews(stream.got).length;
  assert.equal(base, 1);

  // Small +/-200 MiB fluctuations on a 1858 GiB drive with 94 GiB free (5.1%) stay in the same 1% bucket.
  state.disk.freeBytes -= 200 * MiB;
  events.overviewChanged();
  await settle();
  state.disk.freeBytes += 200 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base, "small jitter on large <10% drive suppressed");

  // Healthy backup copy progress ticks (`to`, `chats`, `at`) do not trigger pushes.
  state.copies.to = 1001;
  state.copies.chats = 43;
  state.copies.keepers[0].to = 1001;
  state.copies.keepers[0].at = 1_795_520_030_000;
  state.copies.backup.s3[0].to = 1001;
  state.copies.backup.s3[0].at = 1_795_520_030_000;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base, "healthy routine copies progress suppressed");

  // When a place was last level is what its row says ("N minutes ago"): told again once it moved on by a step.
  state.copies.keepers[0].at = 1_795_520_000_000 + 11 * 60_000;
  state.copies.backup.s3[0].at = 1_795_520_000_000 + 11 * 60_000;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 1, "a later backup time is told within ten minutes");
  base += 1;

  // A large drive's free space as a warning says it is never more than 4 GiB off.
  state.disk.freeBytes -= 5 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 1, "5 GiB less on a large low drive emits");
  base += 1;

  // The first chat on a station changes what is offered on it.
  state.copies.chats = 0;
  events.overviewChanged();
  await settle();
  base = toldOverviews(stream.got).length;
  state.copies.chats = 1;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 1, "its first chat emits");
  base += 1;

  // Crossing into <= 10 GiB still emits.
  state.disk.freeBytes = 8 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 1, "crossing <= 10 GiB emits");

  // A keeper error still emits.
  state.copies.keepers[0].error = "disk full";
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 2, "keeper error emits");

  // Clearing the error and falling behind (keeper.to < copies.to) still emits.
  state.copies.keepers[0].error = null;
  state.copies.keepers[0].to = 900;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 3, "keeper synced->behind emits");

  // `copies.formerly` change still emits.
  state.copies.formerly = ["ws/old"];
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, base + 4, "copies.formerly change emits");

  await stream.close();
});

test("free-disk step hysteresis suppresses boundary oscillation while warning transitions still emit immediately", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const state = {
    counts: { running: 1 },
    disk: { freeBytes: 8 * GiB + 1 * MiB, totalBytes: 100 * GiB },
  };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = await opened(events);

  events.overviewChanged();
  await settle();
  let count = toldOverviews(stream.got).length;
  assert.equal(count, 1);

  // Synthetic trace across a 512 MiB step boundary (1 MiB each side every 10 s for one hour): 0 extra overviews.
  for (let i = 0; i < 360; i++) {
    state.disk.freeBytes = i % 2 === 0 ? 8 * GiB - 1 * MiB : 8 * GiB + 1 * MiB;
    events.overviewChanged();
    await time.adjust(10_000);
    await settle();
  }
  assert.equal(toldOverviews(stream.got).length, count, "low-step boundary oscillation suppressed");

  // Moving past the downward hysteresis margin (128 MiB for a 512 MiB step) emits once, then holds against +/-1 MiB jitter.
  state.disk.freeBytes = 8 * GiB - 127 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, count, "within downward margin holds bucket");

  state.disk.freeBytes = 8 * GiB - 128 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "past downward margin emits");

  for (let i = 0; i < 10; i++) {
    state.disk.freeBytes = 8 * GiB - 128 * MiB + (i % 2 === 0 ? 1 * MiB : -1 * MiB);
    events.overviewChanged();
    await settle();
  }
  assert.equal(toldOverviews(stream.got).length, count, "oscillation around new bucket suppressed");

  // Moving back up requires crossing the upward hysteresis margin (+128 MiB past 8 GiB) before emitting.
  state.disk.freeBytes = 8 * GiB + 127 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, count, "within upward margin holds bucket");

  state.disk.freeBytes = 8 * GiB + 128 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "past upward margin emits");

  for (let i = 0; i < 10; i++) {
    state.disk.freeBytes = 8 * GiB + 128 * MiB + (i % 2 === 0 ? -1 * MiB : 1 * MiB);
    events.overviewChanged();
    await settle();
  }
  assert.equal(toldOverviews(stream.got).length, count, "oscillation around upward threshold suppressed");

  // Large drive pct bucket (1858 GiB total, 4 GiB step, 1 GiB margin) around 92 GiB (pct:23).
  state.disk = { freeBytes: 92 * GiB + 1 * MiB, totalBytes: 1858 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "entering pct:23 emits");

  for (let i = 0; i < 360; i++) {
    state.disk.freeBytes = i % 2 === 0 ? 92 * GiB - 1 * MiB : 92 * GiB + 1 * MiB;
    events.overviewChanged();
    await time.adjust(10_000);
    await settle();
  }
  assert.equal(toldOverviews(stream.got).length, count, "pct-step boundary oscillation suppressed");

  state.disk.freeBytes = 91 * GiB + 1 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, count, "within pct downward margin holds bucket");

  state.disk.freeBytes = 91 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "past pct downward margin emits pct:22");

  state.disk.freeBytes = 92 * GiB + 1 * GiB - 1 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, count, "within pct upward margin holds bucket");

  state.disk.freeBytes = 93 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "past pct upward margin emits pct:23");

  // Warning-level transitions (ok <-> low, ok <-> pct, pct <-> low) still emit immediately at 1 MiB boundaries.
  state.disk = { freeBytes: 10 * GiB + 1 * MiB, totalBytes: 100 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count);

  state.disk.freeBytes = 10 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "ok -> low warning emits immediately");

  state.disk.freeBytes = 10 * GiB + 1 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "low -> ok warning emits immediately");

  state.disk = { freeBytes: 100 * GiB + 1 * MiB, totalBytes: 1000 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count);

  state.disk.freeBytes = 100 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "ok -> pct warning emits immediately");

  state.disk.freeBytes = 100 * GiB + 1 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "pct -> ok warning emits immediately");

  state.disk = { freeBytes: 10 * GiB + 1 * MiB, totalBytes: 1000 * GiB };
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count);

  state.disk.freeBytes = 10 * GiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "pct -> low warning emits immediately");

  state.disk.freeBytes = 10 * GiB + 1 * MiB;
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(stream.got).length, ++count, "low -> pct warning emits immediately");

  await stream.close();
});

test("handover preserves free-disk step hysteresis for resumed streams", async () => {
  const time = testClock();
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const state = {
    counts: { running: 1 },
    disk: { freeBytes: 8 * GiB + 1 * MiB, totalBytes: 100 * GiB },
  };

  const before = setup(time.clock, { file, previous: previous() });
  before.events.follow({ overview: async () => structuredClone(state) });
  const lost = await opened(before.events);
  before.events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(lost.got).length, 1);
  const heard = lost.got.findLast((e) => e.id)!.id!;
  await before.events.handOver();

  const after = setup(time.clock, { file, previous: previous() }, before);
  after.events.follow({ overview: async () => structuredClone(state) });
  const back = await opened(after.events, heard);
  await settle();
  assert.equal(back.resumed, true);

  state.disk.freeBytes = 8 * GiB - 1 * MiB;
  after.events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(back.got).length, 0, "handover keeps disk step hysteresis");

  state.disk.freeBytes = 8 * GiB - 128 * MiB;
  after.events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(back.got).length, 1, "crossing margin after handover emits");

  await lost.close();
  await back.close();
});

test("overviewComparable falls back cleanly on malformed previous or changed pct step size", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const lowSample = { counts: { running: 1 }, disk: { freeBytes: 8 * GiB - 1 * MiB, totalBytes: 100 * GiB } };
  const fresh = overviewComparable(lowSample);
  assert.equal(JSON.parse(fresh).disk.freeBytes, "low:15");

  // Malformed JSON or unexpected freeBytes shapes fall back to exact bucketing without throwing.
  for (const bad of ["not-json", "{}", JSON.stringify({ disk: null }), JSON.stringify({ disk: { freeBytes: 123 } }), JSON.stringify({ disk: { freeBytes: "bad:1" } })]) {
    assert.equal(JSON.parse(overviewComparable(lowSample, bad)).disk.freeBytes, "low:15");
  }

  // When totalBytes changes the pct step size (250 GiB -> 2.5 GiB step vs 400 GiB -> 4 GiB step), do not reuse the old index.
  const prev250 = overviewComparable({ disk: { freeBytes: 25 * GiB - 1 * MiB, totalBytes: 250 * GiB } });
  assert.equal(JSON.parse(prev250).disk.freeBytes, "pct:9");
  const resized400 = overviewComparable({ disk: { freeBytes: 25 * GiB - 1 * MiB, totalBytes: 400 * GiB } }, prev250);
  assert.equal(JSON.parse(resized400).disk.freeBytes, "pct:6");
});

test("overviewChangedKeys reports only changed top-level keys without leaking values", () => {
  const prev = overviewComparable({ counts: { running: 1 }, profiles: [{ id: "p1", secret: "nope" }], move: { offered: true, chats: [] } });
  const next = overviewComparable({ counts: { running: 2 }, profiles: [{ id: "p1", secret: "nope" }], move: { offered: true, chats: ["c1"] } });
  assert.deepEqual(overviewChangedKeys(prev, next), ["counts", "move"]);
  assert.deepEqual(overviewChangedKeys(prev, prev), []);
  assert.deepEqual(overviewChangedKeys("not-json", next), ["?"]);
});

test("background overview triggers coalesce with sessionRemoved while immediate admin triggers flush once and cancel trailing timer", async () => {
  const time = testClock();
  const { events, change } = setup(time.clock);
  const state = { counts: { running: 1, sessions: 3 }, move: { offered: true, chats: [] as string[] }, configTag: "a" };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = await opened(events);

  // First background change when quiet emits immediately.
  events.overviewSoon("move");
  await settle();
  assert.equal(toldOverviews(stream.got).length, 1);

  // Burst of move + config + sessionRemoved within 10s coalesces overview, while session-removed still emits immediately.
  state.move.chats = ["c1"];
  events.overviewSoon("move");
  state.configTag = "b";
  events.overviewSoon("config");
  state.counts.sessions = 2;
  change({ type: "sessionRemoved", key: "s1", ws: "w" } as StoreChange);
  await settle();
  assert.equal(stream.got.filter((e) => e.event === "session-removed").length, 1, "session-removed stays immediate");
  assert.equal(toldOverviews(stream.got).length, 1, "burst overview held for 10s window");

  await time.adjust(10_000);
  await settle();
  const afterCoalesce = toldOverviews(stream.got);
  assert.equal(afterCoalesce.length, 2, "single trailing overview after burst");
  assert.equal(afterCoalesce[1]!.data.counts.sessions, 2);
  assert.equal(afterCoalesce[1]!.data.configTag, "b");

  // Interleaving a background overviewSoon with an immediate overviewChanged flushes immediately and cancels the trailing timer.
  state.counts.running = 2;
  events.overviewSoon("processes");
  await settle();
  assert.equal(toldOverviews(stream.got).length, 2);

  state.configTag = "c";
  events.overviewChanged("admin:network");
  await settle();
  assert.equal(toldOverviews(stream.got).length, 3, "immediate admin trigger flushes right away");

  // Advancing 10s must not fire a redundant trailing push.
  await time.adjust(10_000);
  await settle();
  assert.equal(toldOverviews(stream.got).length, 3, "cancelled trailing timer does not double-push");

  await stream.close();
});

/// `overviewComparable` as it was before it was serialized key by key: what it says must stay byte for byte the same.
function comparableBefore(value: unknown, previous?: string): string {
  const GiB = 1024 ** 3;
  const LOW = 10 * GiB, LOW_STEP = 512 * 1024 ** 2;
  const pctStep = (total: number) => Math.min(4 * GiB, Math.max(2 * GiB, Math.floor(total / 100)));
  const prevBucket = () => {
    if (previous === undefined) return null;
    try {
      const parsed = JSON.parse(previous);
      const disk = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.disk : null;
      if (disk === null || typeof disk !== "object" || Array.isArray(disk) || typeof disk.freeBytes !== "string") return null;
      const match = /^(low|pct):(-?\d+)$/.exec(disk.freeBytes);
      return match === null ? null : { regime: match[1], index: Number(match[2]), total: typeof disk.totalBytes === "number" ? disk.totalBytes : 0 };
    } catch {
      return null;
    }
  };
  const stepped = (regime: string, free: number, step: number) => {
    const prev = prevBucket();
    if (prev !== null && prev.regime === regime && (regime === "low" ? LOW_STEP : prev.total > 0 ? pctStep(prev.total) : 0) === step) {
      const margin = Math.floor(step / 4);
      if (free > prev.index * step - margin && free < (prev.index + 1) * step + margin) return `${regime}:${prev.index}`;
    }
    return `${regime}:${Math.floor(free / step)}`;
  };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  const src = value as Record<string, any>;
  const out: Record<string, unknown> = { ...src };
  delete out.machine;
  const d = src.disk;
  if (d !== null && typeof d === "object" && !Array.isArray(d) && typeof d.freeBytes === "number") {
    const total = typeof d.totalBytes === "number" ? d.totalBytes : 0;
    const free = d.freeBytes;
    out.disk = { ...d, freeBytes: free <= LOW ? stepped("low", free, LOW_STEP) : total > 0 && free * 10 <= total ? stepped("pct", free, pctStep(total)) : "ok" };
  }
  if (Array.isArray(src.processes)) out.processes = src.processes.map((p: any) => (p === null || typeof p !== "object" || Array.isArray(p) ? p : (({ rssMb: _, ...rest }) => rest)(p)));
  const c = src.copies;
  if (c !== null && typeof c === "object" && !Array.isArray(c)) {
    const headTo = typeof c.to === "number" ? c.to : 0;
    const normTarget = (item: any) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
      const { to: tTo, at: tAt, ...rest } = item;
      const synced = typeof tTo === "number" && headTo > 0 ? tTo >= headTo : tTo === headTo;
      return { ...rest, synced, at: typeof tAt === "number" ? Math.floor(tAt / 600_000) : (tAt ?? null) };
    };
    const { to: _to, chats, ...restCopies } = c;
    const normCopies: Record<string, unknown> = { ...restCopies, hasData: headTo > 0, hasChats: typeof chats === "number" ? chats > 0 : (chats ?? null) };
    if (Array.isArray(c.keepers)) normCopies.keepers = c.keepers.map(normTarget);
    if (c.backup !== null && typeof c.backup === "object" && !Array.isArray(c.backup)) normCopies.backup = Array.isArray(c.backup.s3) ? { ...c.backup, s3: c.backup.s3.map(normTarget) } : c.backup;
    out.copies = normCopies;
  }
  return JSON.stringify(out);
}

test("overviewComparable says byte for byte what it said before it was serialized key by key", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const odd = { a: undefined, f: () => 1, s: Symbol("s"), nested: { x: undefined, y: [1, undefined, null, { z: undefined }], "q\"uote": "é\n " }, n: null, nan: Number.NaN, big: 1e21, neg: -0 };
  const samples: unknown[] = [
    null, undefined, 0, "text", true, [], [1, { a: 1 }], {},
    odd,
    { machine: { cpu: 9 }, counts: { running: 1 }, ...odd },
    { disk: { freeBytes: 8 * GiB - 1 * MiB, totalBytes: 100 * GiB, mount: "/" } },
    { disk: { freeBytes: 25 * GiB - 1 * MiB, totalBytes: 250 * GiB } },
    { disk: { freeBytes: 500 * GiB, totalBytes: 1000 * GiB } },
    { disk: { freeBytes: 8 * GiB, totalBytes: Number.POSITIVE_INFINITY } },
    { disk: { freeBytes: Number.NEGATIVE_INFINITY } },
    { disk: { freeBytes: "low:3", totalBytes: 1 } },
    { disk: null, processes: [{ key: "a", rssMb: 12, state: "running" }, null, [1], "x"] },
    { copies: { to: 9, chats: 3, keepers: [{ id: "k", to: 9, at: 1_234_567_890 }, { id: "l", to: 3 }, null], backup: { s3: [{ to: 10, at: "x" }], on: true } } },
    { copies: { to: undefined, chats: undefined, backup: { s3: "no" } } },
    { counts: { running: 2 }, gone: undefined, extra: [1] },
    { counts: { running: 1 }, toJSON: () => ({ said: "itself" }) },
  ];
  for (const value of samples) {
    const fresh = overviewComparable(value);
    assert.equal(fresh, comparableBefore(value), JSON.stringify(value));
    // Against itself and against the other samples told before it (hysteresis across regimes, malformed previous).
    for (const previous of [fresh, "not-json", ...samples.map((s) => overviewComparable(s))]) {
      if (typeof previous !== "string") continue;
      assert.equal(overviewComparable(value, previous), comparableBefore(value, previous));
    }
  }
  // What the memo says changed is what parsing both says, for every pair of samples (a whole one has no keys).
  for (const a of samples) {
    const memoA = overviewComparableMemo(a, null);
    assert.equal(memoA.text, overviewComparable(a));
    if (a !== null && typeof a === "object" && "toJSON" in a) assert.equal(memoA.keys, null, "told as a whole: changed keys are parsed");
    for (const b of samples) {
      const memoB = overviewComparableMemo(b, null);
      if (memoA.keys === null || memoB.keys === null) continue;
      assert.deepEqual(changedKeysFromMemos(memoA, memoB), overviewChangedKeys(memoA.text, memoB.text), `${JSON.stringify(a)} → ${JSON.stringify(b)}`);
    }
  }
  // A hysteresis walk: each told against the last, in the low and the percent regimes and across them.
  let now: string | undefined;
  let before: string | undefined;
  for (let i = 0; i < 400; i++) {
    const free = i < 200 ? 8 * GiB + ((i * 37) % 300) * MiB - 150 * MiB : 30 * GiB + ((i * 53) % 9000) * MiB - 4500 * MiB;
    const value = { counts: { running: i % 3 }, disk: { freeBytes: free, totalBytes: i % 7 === 0 ? 400 * GiB : 300 * GiB } };
    now = overviewComparable(value, now);
    before = comparableBefore(value, before);
    assert.equal(now, before, `step ${i}`);
  }
});

/// `JSON.parse` calls made by the station's events (not by the test reading what it is told), while `during` runs.
/// `by`: only those made under it (a function's name in the stack).
async function parsesIn(during: () => Promise<void>, by = /src[\\/]api[\\/]events\.ts/): Promise<number> {
  let parses = 0;
  const parse = JSON.parse;
  const spy = mock.method(JSON, "parse", function (this: unknown, ...args: Parameters<typeof JSON.parse>) {
    if (by.test(new Error().stack ?? "")) parses++;
    return parse.apply(this, args);
  });
  try {
    await during();
  } finally {
    spy.mock.restore();
  }
  return parses;
}

test("a viewer's overview is told against what it was told without parsing it again, hysteresis and changed keys as before", async () => {
  const time = testClock();
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const pushed: any[] = [];
  const info = mock.method(log, "info", (_at: string, words: string, fields?: any) => void (words === "overview pushed" && pushed.push(fields)));
  try {
    const state = { counts: { running: 1 }, move: { chats: [] as string[] }, disk: { freeBytes: 8 * GiB + 1 * MiB, totalBytes: 100 * GiB } };
    const before = setup(time.clock, { file, previous: previous() });
    before.events.follow({ overview: async () => structuredClone(state) });
    const stream = await opened(before.events);
    const told = () => toldOverviews(stream.got).length;
    before.events.overviewChanged();
    await settle();
    assert.equal(told(), 1);

    // Within the low bucket's margin, and only telemetry moving: suppressed, nothing parsed.
    const quiet = await parsesIn(async () => {
      for (const free of [8 * GiB - 1 * MiB, 8 * GiB - 127 * MiB, 8 * GiB + 100 * MiB]) {
        state.disk.freeBytes = free;
        before.events.overviewChanged();
        await settle();
      }
    });
    assert.equal(quiet, 0, "suppressed tellings parse nothing");
    assert.equal(told(), 1, "hysteresis holds the bucket");

    // A field and, past the margin, the bucket change: told, its keys said, nothing parsed.
    pushed.length = 0;
    const changed = await parsesIn(async () => {
      state.counts.running = 2;
      before.events.overviewChanged("direct");
      await settle();
      state.disk.freeBytes = 8 * GiB - 128 * MiB;
      before.events.overviewChanged("direct");
      await settle();
      state.move.chats = ["c1"];
      state.disk.freeBytes = 8 * GiB - 1 * MiB;
      before.events.overviewChanged("direct");
      await settle();
    });
    assert.equal(changed, 0, "changed tellings parse nothing");
    assert.equal(told(), 4);
    assert.deepEqual(pushed.map((p) => p.changedKeys), [["counts"], ["disk"], ["move"]]);
    assert.ok(pushed.every((p) => p.viewers === 1 && p.suppressed === 0 && p.initial === 0));

    // Taken up by the next process: the first telling parses what was handed over, once; after that, nothing.
    const heard = stream.got.findLast((e) => e.id)!.id!;
    await before.events.handOver();
    const after = setup(time.clock, { file, previous: previous() }, before);
    after.events.follow({ overview: async () => structuredClone(state) });
    state.disk.freeBytes = 8 * GiB - 100 * MiB;
    let back!: Awaited<ReturnType<typeof opened>>;
    const first = await parsesIn(async () => {
      back = await opened(after.events, heard);
      await settle();
    }, /previousDiskBucket|overviewChangedKeys/);
    assert.equal(back.resumed, true);
    assert.equal(first, 1, "what was handed over is parsed once, for its disk bucket, as the stream comes back");
    const toldBack = () => toldOverviews(back.got).length;
    assert.equal(toldBack(), 0, "handed-over hysteresis holds");
    const baseline = toldBack();
    pushed.length = 0;
    const quietBack = await parsesIn(async () => {
      after.events.overviewChanged();
      await settle();
    });
    assert.equal(quietBack, 0, "the suppressed telling after it made its memo");
    state.counts.running = 3;
    const then = await parsesIn(async () => {
      state.disk.freeBytes = 8 * GiB - 127 * MiB;
      after.events.overviewChanged();
      await settle();
        state.counts.running = 4;
      after.events.overviewChanged();
      await settle();
    });
    assert.equal(then, 0, "after the first telling nothing is parsed");
    assert.equal(toldBack(), baseline + 2);
    assert.deepEqual(pushed.map((p) => p.changedKeys), [["counts"], ["counts"]]);
    await stream.close();
    await back.close();
  } finally {
    info.mock.restore();
  }
});

/// `n` viewers' streams, each told an overview of its own.
async function manyViewers(events: Events, n: number) {
  const streams = [];
  for (let i = 0; i < n; i++) {
    const answer = await events.open(viewer(`v${i}@x`), "zh", false, [], [], null);
    streams.push(reader(answer.body as AsyncIterable<Buffer>));
  }
  await settle();
  return streams;
}

test("an overview told to many viewers is made a few at a time, the event loop let go between them", async () => {
  const { events } = setup(testClock().clock);
  const made: string[] = [];
  const between: number[] = [];
  events.follow({
    overview: async (v) => {
      // Something waiting for the event loop as the round begins runs before the round is through.
      if (made.length === 0) setImmediate(() => between.push(made.length));
      made.push(v.email);
      return { who: v.email };
    },
  });
  const n = 10;
  const streams = await manyViewers(events, n);
  made.length = 0;
  events.overviewChanged();
  await settle();
  assert.deepEqual(between, [OVERVIEW_VIEWER_BATCH], "the loop was let go after the first viewers");
  assert.equal(made.length, n);
  for (let i = 0; i < n; i++) {
    const told = toldOverviews(streams[i]!.got);
    assert.deepEqual(told.map((e) => e.data), [{ who: `v${i}@x` }], `v${i}@x is told its own overview once`);
  }
  for (const s of streams) await s.close();
});

test("a handover while an overview is told to many viewers waits for all of them and hands each over", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let holding = false;
  let started = 0;
  let built = 0;
  before.events.follow({
    overview: async (v) => {
      if (holding) started++;
      // The second few wait: the round is under way as the handover begins.
      if (holding && v.email === `v${OVERVIEW_VIEWER_BATCH}@x`) await held;
      if (holding) built++;
      return { who: v.email };
    },
  });
  const n = 10;
  const streams = await manyViewers(before.events, n);
  holding = true;
  before.events.overviewChanged();
  await settle();
  const toldBy = () => streams.filter((s) => (toldOverviews(s.got).length > 0)).length;
  // The held one's few are built but for it; the next few are not begun, and emission coalesces at the end of the round.
  assert.equal(started, 2 * OVERVIEW_VIEWER_BATCH, "only the first two batches have started");
  assert.equal(built, 2 * OVERVIEW_VIEWER_BATCH - 1, "the first few are built, the rest wait");
  assert.equal(toldBy(), 0, "coalesced emission waits for the round to finish");
  let handed = false;
  const handing = before.events.handOver().then(() => void (handed = true));
  await settle();
  assert.equal(handed, false, "the handover waits for the round");
  release();
  await given(handing, "the handover is done once the round is");
  assert.equal(toldBy(), n, "every viewer was told before the handover");
  const written = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(written.overviews.length, n, "each viewer's overview is handed over");
  assert.ok(written.overviews.every(([, text]: [string, string]) => /^\{"who":"v\d+@x"\}$/.test(text)));
  for (const s of streams) await s.close();
});

test("the first overview a taken-up stream is told, changed, says its changed keys from what was handed over, then parses nothing", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const pushed: any[] = [];
  const info = mock.method(log, "info", (_at: string, words: string, fields?: any) => void (words === "overview pushed" && pushed.push(fields)));
  try {
    const state = { counts: { running: 1 }, move: { chats: [] as string[] } };
    const before = setup(time.clock, { file, previous: previous() });
    before.events.follow({ overview: async () => structuredClone(state) });
    const lost = await opened(before.events);
    before.events.overviewChanged();
    await settle();
    const heard = lost.got.findLast((e) => e.id)!.id!;
    await before.events.handOver();

    const after = setup(time.clock, { file, previous: previous() }, before);
    after.events.follow({ overview: async () => structuredClone(state) });
    state.counts.running = 2;
    pushed.length = 0;
    let back!: Awaited<ReturnType<typeof opened>>;
    const first = await parsesIn(async () => {
      back = await opened(after.events, heard);
      await settle();
    }, /previousDiskBucket|overviewChangedKeys/);
    assert.equal(back.resumed, true);
    assert.equal(first, 3, "what was handed over is parsed once for its disk bucket, and with the new one for what changed");
    assert.deepEqual(toldOverviews(back.got).map((e) => e.data.counts.running), [2]);
    assert.deepEqual(pushed.map((p) => p.changedKeys), [["counts"]]);

    pushed.length = 0;
    const then = await parsesIn(async () => {
      state.move.chats = ["c1"];
      after.events.overviewChanged();
      await settle();
    });
    assert.equal(then, 0, "the next round parses nothing");
    assert.deepEqual(pushed.map((p) => p.changedKeys), [["move"]]);
    await lost.close();
    await back.close();
  } finally {
    info.mock.restore();
  }
});

test("two devices of the same person track overview independently: reconnect order causes no push, and a lockDevice change pushes only to that device", async () => {
  const { events } = setup(testClock().clock);
  const locks = new Map<string, { base: string; proof: string }>([
    ["dev-a", { base: "base-a1", proof: "proof-a1" }],
    ["dev-b", { base: "base-b1", proof: "proof-b1" }],
  ]);
  const shared = { profiles: [{ id: "p1" }], counts: { running: 1 } };
  let sharedBuilds = 0;
  events.follow({
    overview: async (v, _lang, round) => {
      let body = round?.get("shared");
      if (body === undefined) {
        sharedBuilds++;
        body = shared;
        round?.set("shared", body);
      }
      return {
        ...(body as object),
        viewer: { via: "mesh", ...v, lockDevice: locks.get(v.device) },
      };
    },
  });
  const devAViewer = { ...viewer("a@x"), device: "dev-a", lockDevice: locks.get("dev-a") };
  const devBViewer = { ...viewer("a@x"), device: "dev-b", lockDevice: locks.get("dev-b") };
  const sA1 = reader((await events.open(devAViewer, "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  const sB = reader((await events.open(devBViewer, "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  events.overviewChanged();
  await settle();
  assert.equal(sharedBuilds, 1, "both devices share one round computation");
  assert.equal(toldOverviews(sA1.got).length, 1);
  assert.equal(toldOverviews(sB.got).length, 1);
  assert.equal(toldOverviews(sA1.got)[0]!.data.viewer.device, "dev-a");
  assert.equal(toldOverviews(sB.got)[0]!.data.viewer.device, "dev-b");

  // Reconnect dev-a behind dev-b so client order flips (dev-b is now first): neither device gets a spurious push.
  const heardA = sA1.got.findLast((e) => e.id)!.id!;
  await sA1.close();
  const sA2 = reader((await events.open(devAViewer, "zh", false, [], [], heardA)).body as AsyncIterable<Buffer>);
  await settle();
  assert.equal(toldOverviews(sA2.got).length, 0, "reconnecting dev-a unchanged causes no push");
  events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(sA2.got).length, 0, "broadcast after client reorder causes no push to dev-a");
  assert.equal(toldOverviews(sB.got).length, 1, "broadcast after client reorder causes no push to dev-b");

  // Only dev-a's lockDevice changes (e.g. approved in safe mode): pushed to dev-a alone, not dev-b.
  locks.set("dev-a", { base: "base-a2", proof: "proof-a2" });
  events.overviewChanged();
  await settle();
  const aUpdates = toldOverviews(sA2.got);
  assert.equal(aUpdates.length, 1, "dev-a receives its lockDevice update");
  assert.deepEqual(aUpdates[0]!.data.viewer.lockDevice, { base: "base-a2", proof: "proof-a2" });
  assert.equal(toldOverviews(sB.got).length, 1, "dev-b receives nothing when only dev-a's lockDevice changes");

  await sA2.close();
  await sB.close();
});

test("serializeRawOverview matches JSON.stringify byte for byte across edge cases", () => {
  const samples: unknown[] = [
    null, 0, "abc", true, [1, undefined, { a: 2 }], {},
    { machine: { cpu: 1 }, disk: { freeBytes: 123, totalBytes: 456 }, processes: [{ pid: 1, rssMb: 99 }], copies: { to: 5, chats: 2 }, counts: { running: 1 }, skip: undefined, fn: () => 1, sym: Symbol("x"), neg: -0, nan: Number.NaN },
    { counts: { running: 1 }, toJSON: () => ({ custom: true }) },
  ];
  for (const s of samples) {
    assert.equal(serializeRawOverview(s), JSON.stringify(s));
  }
});

test("large per-device overviews do not exhaust EventLog KEPT_BYTES and resuming across handover still catches missed overviews", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const big = "x".repeat(160_000);
  let count = 1;
  const before = setup(time.clock, { file, previous: previous() });
  before.events.follow({
    overview: async (v, _lang, round) => {
      let payload = round?.get("payload");
      if (payload === undefined) {
        payload = { big, counts: { running: count } };
        round?.set("payload", payload);
      }
      return { ...(payload as object), viewer: { via: "mesh", ...v } };
    },
  });
  // Open 60 devices (> 9.6 MB of overviews if pinned in EventLog, exceeding the 8 MB KEPT_BYTES cap).
  const streams: Awaited<ReturnType<typeof opened>>[] = [];
  for (let i = 0; i < 60; i++) {
    const v = { ...viewer(`u${i}@x`), device: `d${i}` };
    const ans = await before.events.open(v, "zh", false, [], [], null);
    streams.push({ resumed: false, ...reader(ans.body as AsyncIterable<Buffer>) });
  }
  before.change({ type: "session", key: "s1" });
  before.events.overviewChanged();
  await settle();
  // Capture an earlier id on device 0 before a second overview push, then close device 0 and keep a sibling stream open.
  const v0 = { ...viewer("u0@x"), device: "d0" };
  const heardBefore = streams[0]!.got.findLast((e) => e.id)!.id!;
  const sibling = reader((await before.events.open(v0, "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  await streams[0]!.close();
  count = 2;
  before.events.overviewChanged();
  await settle();
  assert.equal(toldOverviews(sibling.got).length, 1);
  // Hand over to next process; device 0 resumes from heardBefore even though 60 x 160 KB overviews were sent.
  await before.events.handOver();
  const after = setup(time.clock, { file, previous: previous() }, before);
  after.events.follow({
    overview: async (v, _lang, round) => {
      let payload = round?.get("payload");
      if (payload === undefined) {
        payload = { big, counts: { running: count } };
        round?.set("payload", payload);
      }
      return { ...(payload as object), viewer: { via: "mesh", ...v } };
    },
  });
  const ansBack = await after.events.open(v0, "zh", false, [], [], heardBefore);
  assert.equal((ansBack.headers as Record<string, string>)["stillfail-resumed"], "1", "EventLog was not evicted by 60 x 160 KB overviews");
  const back = reader(ansBack.body as AsyncIterable<Buffer>);
  await settle();
  const ovs = toldOverviews(back.got);
  assert.equal(ovs.length, 1, "resuming stream receives the missed overview after handover");
  assert.equal(ovs[0]!.data.counts.running, 2);
  await back.close();
  await sibling.close();
  for (let i = 1; i < streams.length; i++) await streams[i]!.close();
});

test("missed overview catch-up on resume emits a strictly increasing id and does not rewind Last-Event-ID", async () => {
  const { events, overview, change } = setup(testClock().clock);
  const v = { ...viewer("a@x"), device: "dev-mono" };
  const s1 = reader((await events.open(v, "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  change({ type: "session", key: "s1" });
  await settle();
  const heard1 = s1.got.findLast((e) => e.id)!.id!;
  const sibling = reader((await events.open(v, "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  await s1.close();

  // While s1 is disconnected: overview updates first (older seq), then thread entries arrive (newer seq).
  overview.running = 7;
  events.overviewChanged();
  await settle();
  change({ type: "thread", id: 9, entries: [{ n: 1 } as any] });
  await settle();
  const siblingOvsBefore = toldOverviews(sibling.got).length;
  assert.equal(siblingOvsBefore, 1);

  // s1 resumes from heard1: receives replayed thread, then catch-up overview with strictly larger id.
  const s2 = reader((await events.open(v, "zh", false, [], [], heard1)).body as AsyncIterable<Buffer>);
  await settle();
  const seqs = s2.got.filter((e) => e.id).map((e) => Number(e.id!.split(".")[1]));
  assert.ok(seqs.length >= 2, `expected thread + overview events, got ${JSON.stringify(seqs)}`);
  for (let i = 1; i < seqs.length; i++) {
    assert.ok(seqs[i]! > seqs[i - 1]!, `expected strictly increasing ids, got ${JSON.stringify(seqs)}`);
  }
  assert.equal(s2.got.filter((e) => e.event === "thread").length, 1);
  assert.equal(toldOverviews(s2.got).length, 1);
  assert.equal(toldOverviews(sibling.got).length, siblingOvsBefore, "sibling does not get a duplicate overview");

  // Reconnecting again from s2's last id must not replay the thread event or push another overview.
  const heard2 = s2.got.findLast((e) => e.id)!.id!;
  await s2.close();
  const s3 = reader((await events.open(v, "zh", false, [], [], heard2)).body as AsyncIterable<Buffer>);
  await settle();
  assert.equal(s3.got.filter((e) => e.event === "thread").length, 0, "no duplicate thread replay after catch-up");
  assert.equal(toldOverviews(s3.got).length, 0, "no duplicate overview after catch-up");

  await s3.close();
  await sibling.close();
});

test("an overview handed over by viewer alone (no device) is no baseline: the device is told it whole, and no such key is handed on", async () => {
  const time = testClock();
  const file = join(mkdtempSync(join(tmpdir(), "events-")), "run", "events.json");
  const before = setup(time.clock, { file, previous: previous() });
  const s0 = await opened(before.events);
  before.events.overviewChanged();
  await settle();
  const heard = s0.got.findLast((e) => e.id)!.id!;
  await before.events.handOver();
  // Rewrite handed-over overviews to 3-part viewerKeys (without device, as a process before devices were kept apart
  // wrote them), one of a viewer offline.
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  legacy.overviews = [
    ["a@x\0w\0zh", JSON.stringify({ running: 0 })],
    ["ghost@x\0w\0zh", JSON.stringify({ running: 0 })],
  ];
  delete legacy.overviewSeqs;
  writeFileSync(file, JSON.stringify(legacy));

  const after = setup(time.clock, { file, previous: previous() }, before);
  const back = await opened(after.events, heard);
  await settle();
  assert.deepEqual(back.got.filter((e) => e.event === "overview").map((e) => e.data), [{ running: 0 }], "told whole, a viewer's key read as none");
  assert.equal(back.got.filter((e) => e.event === "overview-patch").length, 0);
  await after.events.handOver();

  const nextHanded = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(nextHanded.overviews.every(([k]: [string, string]) => k.split("\0").length === 4), `no device-less keys carried over: ${JSON.stringify(nextHanded.overviews)}`);
  assert.ok(nextHanded.overviews.some(([k]: [string, string]) => k === "a@x\0w\0zh\0d"));
  await s0.close();
  await back.close();
});

test("every stream is told its overview whole on baseline, then overview-patch with only what moved comparably, del, and null values", async () => {
  const { events } = setup(testClock().clock);
  const GiB = 1024 ** 3;
  const state: Record<string, any> = {
    counts: { sessions: 3, running: 1, warm: 2 },
    profiles: [{ id: "p1", name: "alpha" }],
    interrupted: { count: 2 },
    machine: { cpu: 10 },
    disk: { freeBytes: 50 * GiB, totalBytes: 100 * GiB },
    processes: [{ pgid: 42, runtime: "claude", rssMb: 120 }],
    copies: { to: 10, chats: 5, keepers: [{ id: "k1", to: 10, at: 60_000 }] },
  };
  events.follow({ overview: async () => structuredClone(state) });
  const v = { ...viewer("a@x"), device: "dev-mix" };
  const optedIn = reader((await events.open(v, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  // (every stream takes patches since OLDEST_CORE 11846: the route reads no `overviewPatch=1`)
  const sibling = reader((await events.open(v, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);

  // Initial push: both streams receive full `overview` to establish baseline.
  events.overviewChanged();
  await settle();
  assert.equal(optedIn.got.filter((e) => e.event === "overview").length, 1);
  assert.equal(optedIn.got.filter((e) => e.event === "overview-patch").length, 0);
  assert.equal(sibling.got.filter((e) => e.event === "overview").length, 1);

  // Only `counts` changes comparably, `interrupted` disappears, and normalized/stripped fields move within their buckets.
  state.counts.running = 2;
  delete state.interrupted;
  state.machine.cpu = 77;
  state.disk.freeBytes = 49 * GiB;
  state.processes[0].rssMb = 345;
  state.copies.to = 12;
  state.copies.keepers[0].to = 12;
  events.overviewChanged();
  await settle();

  const patches = optedIn.got.filter((e) => e.event === "overview-patch");
  assert.equal(patches.length, 1, "the stream gets overview-patch");
  assert.equal(optedIn.got.filter((e) => e.event === "overview").length, 1, "the stream does not get full overview");
  assert.equal(sibling.got.filter((e) => e.event === "overview").length, 1, "nor its sibling");
  assert.deepEqual(sibling.got.filter((e) => e.event === "overview-patch").map((e) => e.raw), patches.map((e) => e.raw), "its sibling the same patch");
  assert.deepEqual(patches[0]!.data.set.counts, { sessions: 3, running: 2, warm: 2 });
  assert.equal(patches[0]!.data.set.profiles, undefined, "unchanged large keys omitted from patch");
  assert.deepEqual(patches[0]!.data.del, ["interrupted"]);
  // Readings that moved within their step ride along no more (the Pion station's `overview_delta.pion` alike).
  assert.deepEqual(Object.keys(patches[0]!.data.set), ["counts"], "readings moving within their step stay out of a counts tick");
  assert.ok(patches[0]!.raw.endsWith('data: {"set":{"counts":{"sessions":3,"running":2,"warm":2}},"del":["interrupted"]}\n\n'));

  // A reading whose compared form moves goes raw: the disk across its step, a process come.
  state.disk.freeBytes = 5 * GiB;
  state.processes.push({ pgid: 43, runtime: "codex", rssMb: 80 });
  events.overviewChanged();
  await settle();
  const moved = optedIn.got.filter((e) => e.event === "overview-patch")[1]!;
  assert.deepEqual(Object.keys(moved.data.set).sort(), ["disk", "processes"]);
  assert.equal(moved.data.set.disk.freeBytes, 5 * GiB);
  assert.equal(moved.data.set.processes[0].rssMb, 345, "a reading that goes is sent raw");

  // Legitimate top-level `null` value goes into `set`, never `del`.
  state.disk = null;
  events.overviewChanged();
  await settle();
  const patch2 = optedIn.got.filter((e) => e.event === "overview-patch")[2]!;
  assert.equal(patch2.data.set.disk, null);
  assert.equal(patch2.data.del, undefined);

  await optedIn.close();
  await sibling.close();
});

test("same-device afresh stream resets memo so opted-in sibling receives full overview before patches resume", async () => {
  const { events } = setup(testClock().clock);
  const state = { counts: { running: 1 }, profiles: [{ id: "p1" }] };
  events.follow({ overview: async () => structuredClone(state) });
  const v = { ...viewer("a@x"), device: "dev-tabs" };

  const tab1 = reader((await events.open(v, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  events.overviewChanged();
  await settle();
  assert.equal(tab1.got.filter((e) => e.event === "overview").length, 1);

  state.counts.running = 2;
  events.overviewChanged();
  await settle();
  assert.equal(tab1.got.filter((e) => e.event === "overview-patch").length, 1);

  // Second tab on the same device connects afresh (`since = null`), clearing the shared device memo.
  const tab2 = reader((await events.open(v, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  state.counts.running = 3;
  events.overviewChanged();
  await settle();
  assert.equal(tab1.got.filter((e) => e.event === "overview").length, 2, "tab1 receives full overview after afresh reset");
  assert.equal(tab1.got.filter((e) => e.event === "overview-patch").length, 1, "tab1 does not receive a patch against stale memo");
  assert.equal(tab2.got.filter((e) => e.event === "overview").length, 1, "tab2 receives full overview");
  assert.equal(tab2.got.filter((e) => e.event === "overview-patch").length, 0);

  // Subsequent change goes back to overview-patch for both tabs.
  state.counts.running = 4;
  events.overviewChanged();
  await settle();
  assert.equal(tab1.got.filter((e) => e.event === "overview-patch").length, 2);
  assert.equal(tab2.got.filter((e) => e.event === "overview-patch").length, 1);

  await tab1.close();
  await tab2.close();
});

test("resuming overviewPatch stream gets full overview first (never replayed patches) with id above replayed events", async () => {
  const { events, change } = setup(testClock().clock);
  const state: Record<string, any> = { counts: { running: 1 }, profiles: [{ id: "p1" }] };
  events.follow({ overview: async () => structuredClone(state) });
  const v = { ...viewer("a@x"), device: "dev-resume-patch" };

  const s1 = reader((await events.open(v, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  events.overviewChanged();
  await settle();
  const heard1 = s1.got.findLast((e) => e.id)!.id!;
  const sibling = reader((await events.open(v, "zh", false, [], [], heard1, false, [], false, null)).body as AsyncIterable<Buffer>);
  await s1.close();

  // While s1 is disconnected: two overview-patches happen interleaved with two thread events.
  state.profiles = [{ id: "p1" }, { id: "p2" }];
  events.overviewChanged();
  await settle();
  change({ type: "thread", id: 9, entries: [{ n: 1 } as any] });
  await settle();
  state.counts.running = 5;
  events.overviewChanged();
  await settle();
  change({ type: "thread", id: 9, entries: [{ n: 2 } as any] });
  await settle();
  assert.equal(sibling.got.filter((e) => e.event === "overview-patch").length, 2, "connected sibling received both patches");
  const siblingFullBefore = sibling.got.filter((e) => e.event === "overview").length;

  // s1 resumes from heard1: replays both thread events, 0 patches, then full overview with id > all replayed ids.
  const s2 = reader((await events.open(v, "zh", false, [], [], heard1, false, [], false, null)).body as AsyncIterable<Buffer>);
  await settle();
  assert.equal(s2.got.filter((e) => e.event === "thread").length, 2);
  assert.equal(s2.got.filter((e) => e.event === "overview-patch").length, 0, "missed patches are never replayed");
  const ovEvents = s2.got.filter((e) => e.event === "overview" || e.event === "overview-patch");
  assert.equal(ovEvents.length, 1);
  assert.equal(ovEvents[0]!.event, "overview", "first overview-related event on resume is full overview");
  assert.deepEqual(ovEvents[0]!.data, state, "catch-up overview includes all changes missed while offline");
  const seqs = s2.got.filter((e) => e.id).map((e) => Number(e.id!.split(".")[1]));
  for (let i = 1; i < seqs.length; i++) {
    assert.ok(seqs[i]! > seqs[i - 1]!, `strictly increasing ids expected, got ${JSON.stringify(seqs)}`);
  }
  assert.equal(sibling.got.filter((e) => e.event === "overview").length, siblingFullBefore);

  // Subsequent change sends overview-patch to both s2 and sibling.
  state.counts.running = 6;
  events.overviewChanged();
  await settle();
  assert.equal(s2.got.filter((e) => e.event === "overview-patch").length, 1);
  assert.equal(sibling.got.filter((e) => e.event === "overview-patch").length, 3);

  await s2.close();
  await sibling.close();
});

test("GET /events route patches every stream whatever it says (runtime-compat projects patches); profilePatch=1 alone chooses profile rows", async () => {
  const { routes } = await import("../src/api/routes/events.ts");
  const { RUNTIME_KINDS } = await import("../src/agents/runtime.ts");
  const calls: [number, boolean][] = [];
  const fakeEvents = {
    open: async (...args: any[]) => {
      calls.push([args.length, args[10]?.profilePatch === true]);
      return { status: 200, headers: {}, body: Buffer.from("") };
    },
  } as any;
  const route = routes({ events: fakeEvents, sessionExists: () => true } as any)[0]!;
  const baseReq = {
    method: "GET",
    path: "/events",
    query: [["overviewPatch", "1"]] as [string, string][],
    viewer: viewer("a@x"),
    lang: "zh" as const,
    body: Buffer.from(""),
  };
  const preKiroRuntimes = RUNTIME_KINDS.filter((k) => k !== "kiro").join(",");
  const modern = { "stillfail-runtimes": RUNTIME_KINDS.join(","), "stillfail-profile-services": "1" };
  // A core saying no runtimes, a pre-Kiro one, one missing the profile-services header: patched (runtime-compat).
  await route.handle({ ...baseReq, headers: {} }, []);
  await route.handle({ ...baseReq, headers: { "stillfail-runtimes": preKiroRuntimes, "stillfail-profile-services": "1" } }, []);
  await route.handle({ ...baseReq, headers: { "stillfail-runtimes": RUNTIME_KINDS.join(",") } }, []);
  // Saying no `overviewPatch=1` chooses nothing; `profilePatch=1`, with it or alone, profile rows.
  await route.handle({ ...baseReq, query: [], headers: modern }, []);
  await route.handle({ ...baseReq, query: [["overviewPatch", "1"], ["profilePatch", "1"]], headers: modern }, []);
  await route.handle({ ...baseReq, query: [["profilePatch", "1"]], headers: modern }, []);
  assert.deepEqual(calls, [[11, false], [11, false], [11, false], [11, false], [11, true], [11, true]]);
});
test("counts-only changes reach every device at once as overview-patch, none held back", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const state = { counts: { running: 1 }, profiles: [{ id: "p1" }] };
  events.follow({ overview: async () => structuredClone(state) });
  const vPatch = { ...viewer("a@x"), device: "dev-patch" };
  const vQuiet = { ...viewer("a@x"), device: "dev-quiet" };
  const patchStream = reader((await events.open(vPatch, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  const quietStream = reader((await events.open(vQuiet, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);

  // t=0: baseline for both devices.
  events.overviewChanged();
  await settle();
  assert.equal(patchStream.got.filter((e) => e.event === "overview").length, 1);
  assert.equal(quietStream.got.filter((e) => e.event === "overview").length, 1);

  // t=10s and t=20s: counts-only changes reach both devices at once as overview-patch.
  for (const nextRunning of [2, 3]) {
    await time.adjust(10_000);
    state.counts.running = nextRunning;
    events.overviewSoon("sessionState");
    await settle();
  }
  for (const stream of [patchStream, quietStream]) {
    assert.deepEqual(stream.got.filter((e) => e.event === "overview-patch").map((p) => p.data.set.counts.running), [2, 3]);
    assert.equal(stream.got.filter((e) => e.event === "overview").length, 1);
  }

  // t=30s: nothing comes late.
  await time.adjust(10_000);
  await settle();
  for (const stream of [patchStream, quietStream]) assert.equal(toldOverviews(stream.got).length, 3);

  await patchStream.close();
  await quietStream.close();
});
test("overview broadcast shares one EventLog seq across devices with identical payloads, keeps distinct seqs for distinct payloads, and preserves Last-Event-ID resume", async () => {
  const { events, change } = setup(testClock().clock);
  let profiles = [{ id: "p1" }];
  let extraForC = 0;
  events.follow({
    overview: async (v) => ({
      device: v.device,
      counts: { running: v.device === "dev-c" ? extraForC : 1 },
      profiles: structuredClone(profiles),
    }),
  });

  const va = { ...viewer("a@x"), device: "dev-a" };
  const vb = { ...viewer("a@x"), device: "dev-b" };
  const vc = { ...viewer("a@x"), device: "dev-c" };

  const sa = reader((await events.open(va, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  const sb = reader((await events.open(vb, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  const sc = reader((await events.open(vc, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);

  // Round 1: initial full overviews differ by `device` field -> 3 distinct seq ids.
  events.overviewChanged();
  await settle();
  const baseA = sa.got.find((e) => e.event === "overview")!;
  const baseB = sb.got.find((e) => e.event === "overview")!;
  const baseC = sc.got.find((e) => e.event === "overview")!;
  assert.notEqual(baseA.id, baseB.id, "distinct full overview payloads get distinct seq ids");
  assert.notEqual(baseA.id, baseC.id);
  assert.notEqual(baseB.id, baseC.id);

  // Round 2: profiles changes identically for dev-a and dev-b, while dev-c also changes counts ->
  // dev-a and dev-b share ONE seq id; dev-c gets a distinct seq id.
  profiles = [{ id: "p1" }, { id: "p2" }];
  extraForC = 7;
  events.overviewChanged();
  await settle();
  const patchA = sa.got.find((e) => e.event === "overview-patch")!;
  const patchB = sb.got.find((e) => e.event === "overview-patch")!;
  const patchC = sc.got.find((e) => e.event === "overview-patch")!;
  assert.equal(patchA.id, patchB.id, "byte-identical overview-patch payloads share one EventLog seq");
  assert.deepEqual(patchA.data, patchB.data);
  assert.notEqual(patchA.id, patchC.id, "distinct overview-patch payload allocates its own seq");

  // Resume dev-a from the shared seq after a subsequent logged thread event:
  // only the subsequent thread event is replayed (no duplicate prior events, no missed events, strictly monotonic).
  const sharedId = patchA.id!;
  await sa.close();
  change({ type: "thread", id: 42, entries: [{ n: 1 } as any] });
  await settle();
  const sa2 = reader((await events.open(va, "zh", false, [], [], sharedId, false, [], false, null)).body as AsyncIterable<Buffer>);
  await settle();
  assert.equal(sa2.got.filter((e) => e.event === "thread").length, 1);
  assert.equal(sa2.got.filter((e) => e.event === "overview" || e.event === "overview-patch").length, 0, "overview unchanged since sharedId");
  const seqs1 = sa2.got.filter((e) => e.id).map((e) => Number(e.id!.split(".")[1]));
  assert.ok(seqs1[0]! > Number(sharedId.split(".")[1]));

  // Keep a second tab on dev-a so dev-a's overviewToldSeq advances while sa is disconnected.
  const saSibling = reader((await events.open(va, "zh", false, [], [], sharedId, false, [], false, null)).body as AsyncIterable<Buffer>);
  await settle();

  // Disconnect sa2, advance overview (seen by saSibling, raising dev-a's overviewToldSeq > sharedId) + another thread event,
  // then resume from sharedId -> replays both thread events and sends a full overview catch-up with id strictly above replayed events.
  await sa2.close();
  profiles = [{ id: "p1" }, { id: "p2" }, { id: "p3" }];
  events.overviewChanged();
  await settle();
  change({ type: "thread", id: 42, entries: [{ n: 2 } as any] });
  await settle();
  const sa3 = reader((await events.open(va, "zh", false, [], [], sharedId, false, [], false, null)).body as AsyncIterable<Buffer>);
  await settle();
  assert.equal(sa3.got.filter((e) => e.event === "thread").length, 2);
  const catchUp = sa3.got.filter((e) => e.event === "overview" || e.event === "overview-patch");
  assert.equal(catchUp.length, 1);
  assert.equal(catchUp[0]!.event, "overview", "missed overview after sharedId triggers full catch-up");
  assert.equal(catchUp[0]!.data.profiles.length, 3);
  const seqs2 = sa3.got.filter((e) => e.id).map((e) => Number(e.id!.split(".")[1]));
  for (let i = 1; i < seqs2.length; i++) {
    assert.ok(seqs2[i]! > seqs2[i - 1]!, `expected strictly increasing ids, got ${JSON.stringify(seqs2)}`);
  }

  await sa3.close();
  await saSibling.close();
  await sb.close();
  await sc.close();
});

test("afresh stream opening mid-round across overview batch yields forces full overview instead of stale patch", async () => {
  const { events } = setup(testClock().clock);
  let rev = 1;
  let releaseChunk1!: () => void;
  const chunk1Gate = new Promise<void>((r) => (releaseChunk1 = r));
  let hitChunk1 = false;
  events.follow({
    overview: async (v) => {
      if (rev === 2 && v.device === "dev-4") {
        hitChunk1 = true;
        await chunk1Gate;
      }
      return { device: v.device, counts: { running: rev } };
    },
  });

  // 5 devices so flush spans 2 batches (OVERVIEW_VIEWER_BATCH = 4).
  const devs = ["dev-0", "dev-1", "dev-2", "dev-3", "dev-4"].map((device) => ({ ...viewer("a@x"), device }));
  const streams = await Promise.all(
    devs.map(async (v) => reader((await events.open(v, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>)),
  );
  events.overviewChanged();
  await settle();

  // Start round 2; dev-0 is prepared in chunk 0, then chunk 1 pauses at dev-4.
  rev = 2;
  events.overviewChanged();
  while (!hitChunk1) await new Promise<void>((r) => setImmediate(r));

  // While round 2 is mid-flight, a fresh (`since = null`) stream opens for dev-0, clearing its overviewMemo.
  const freshDev0 = reader((await events.open(devs[0]!, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  releaseChunk1();
  await settle();

  assert.equal(freshDev0.got.filter((e) => e.event === "overview-patch").length, 0, "fresh mid-round stream must not get patch");
  assert.equal(freshDev0.got.filter((e) => e.event === "overview").length, 1, "fresh mid-round stream falls back to full overview");
  assert.equal(streams[0]!.got.filter((e) => e.event === "overview").length, 2, "existing dev-0 stream also gets full overview");
  assert.equal(streams[1]!.got.filter((e) => e.event === "overview-patch").length, 1, "unaffected device still gets overview-patch");

  await freshDev0.close();
  await Promise.all(streams.map((s) => s.close()));
});

test("slow client coalesces 100 consecutive overview changes into at most 1-2 snapshots ending on the latest state", async () => {
  const { events, change } = setup(testClock().clock);
  let rev = 1;
  events.follow({
    overview: async (v) => ({
      device: v.device,
      counts: { running: rev },
      profiles: [{ id: `p-${rev}` }],
    }),
  });

  const parseBlock = (raw: string) => {
    let id: string | undefined;
    let event = "";
    let data = "";
    for (const line of raw.trimEnd().split("\n")) {
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data = line.slice(6);
    }
    return { id, event, data: data ? JSON.parse(data) : undefined };
  };

  const drainAvailable = async (it: AsyncIterator<Buffer>, count: number) => {
    const out: { id?: string; event: string; data: any }[] = [];
    for (let i = 0; i < count; i++) {
      const next = await it.next();
      if (next.done) break;
      out.push(parseBlock(next.value.toString("utf8")));
    }
    return out;
  };

  // Two slow clients:
  // - slowPatch: reads baseline #1, then stalls across 100 changes -> merges into 1 overview-patch (#101), never amplifying to full.
  // - stalledFromStart: never reads before 101 rounds finish -> pending full stays full, receives 1 full snapshot (#101).
  const vPatch = { ...viewer("a@x"), device: "dev-slow-patch" };
  const vStalled = { ...viewer("a@x"), device: "dev-stalled-start" };

  const itPatch = ((await events.open(vPatch, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const itStalled = ((await events.open(vStalled, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();

  // Baseline round 1.
  events.overviewChanged();
  await settle();

  // slowPatch reads retry + made + id + baseline overview (4 pieces), then stalls.
  const initPatch = await drainAvailable(itPatch, 4);
  assert.equal(initPatch[3]!.event, "overview");
  assert.equal(initPatch[3]!.data.counts.running, 1);

  // Fire 100 consecutive overview changes while both slow streams do NOT read,
  // interleaving 3 thread events to verify order & Last-Event-ID monotonicity.
  for (let i = 2; i <= 101; i++) {
    rev = i;
    events.overviewChanged();
    await settle();
    if (i === 25 || i === 50 || i === 75) {
      change({ type: "thread", id: 7, entries: [{ n: i } as any] });
      await settle();
    }
  }

  // Drain slowPatch: 3 thread events + 1 merged overview-patch (#101) = 4 frames (never amplified to full).
  const afterPatch = await drainAvailable(itPatch, 4);
  assert.deepEqual(
    afterPatch.map((e) => e.event),
    ["thread", "thread", "thread", "overview-patch"],
    "slow client merges queued patches into 1 overview-patch instead of amplifying to full",
  );
  assert.equal(afterPatch[3]!.data.set.counts.running, 101);
  assert.equal(afterPatch[3]!.data.set.profiles[0].id, "p-101");

  // Verify strictly increasing Last-Event-ID across baseline + interleaved threads + coalesced overview.
  for (const [label, seqEvents] of [
    ["patch", [...initPatch, ...afterPatch]],
  ] as const) {
    const seqs = seqEvents.filter((e) => e.id).map((e) => Number(e.id!.split(".")[1]));
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i]! > seqs[i - 1]!, `${label}: expected strictly increasing ids, got ${JSON.stringify(seqs)}`);
    }
  }

  // Drain stalledFromStart: retry + made + id + 3 threads + 1 latest full overview (#101) = 7 frames (only 1 snapshot total!).
  const allStalled = await drainAvailable(itStalled, 7);
  const stalledOvs = allStalled.filter((e) => e.event === "overview" || e.event === "overview-patch");
  assert.equal(stalledOvs.length, 1, "client stalled before baseline receives only 1 snapshot total");
  assert.equal(stalledOvs[0]!.event, "overview");
  assert.equal(stalledOvs[0]!.data.counts.running, 101);

  // Once stalledFromStart and slowPatch drain, round 102 delivers incremental overview-patch to both.
  rev = 102;
  events.overviewChanged();
  await settle();
  const resumedPatch = await drainAvailable(itPatch, 1);
  const resumedStalled = await drainAvailable(itStalled, 1);
  assert.equal(resumedPatch[0]!.event, "overview-patch");
  assert.equal(resumedPatch[0]!.data.set.counts.running, 102);
  assert.equal(resumedStalled[0]!.event, "overview-patch");
  assert.equal(resumedStalled[0]!.data.set.counts.running, 102);

  await itPatch.return?.();
  await itStalled.return?.();
});

test("two back-to-back overview-patches merge set/del into one patch matching step-by-step application", async () => {
  const { events } = setup(testClock().clock);
  let snap: Record<string, unknown> = {
    keep: "v0",
    a: 1,
    b: 2,
    gone: "bye",
  };
  events.follow({
    overview: async (v) => ({ device: v.device, ...snap }),
  });

  const parseBlock = (raw: string) => {
    let id: string | undefined;
    let event = "";
    let data = "";
    for (const line of raw.trimEnd().split("\n")) {
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data = line.slice(6);
    }
    return { id, event, data: data ? JSON.parse(data) : undefined };
  };

  const applyPatch = (base: Record<string, unknown>, patch: { set?: Record<string, unknown>; del?: string[] }) => {
    const out = { ...base };
    for (const k of patch.del ?? []) delete out[k];
    if (patch.set) Object.assign(out, patch.set);
    return out;
  };

  const vFast = { ...viewer("a@x"), device: "dev-fast-ref" };
  const vBurst = { ...viewer("a@x"), device: "dev-burst-merge" };
  const itFast = ((await events.open(vFast, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const itBurst = ((await events.open(vBurst, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();

  // Baseline round 0.
  events.overviewChanged();
  await settle();
  let baseFast: Record<string, unknown> = {};
  let baseBurst: Record<string, unknown> = {};
  for (let i = 0; i < 4; i++) {
    const f = parseBlock((await itFast.next()).value.toString("utf8"));
    const b = parseBlock((await itBurst.next()).value.toString("utf8"));
    if (f.event === "overview") baseFast = f.data;
    if (b.event === "overview") baseBurst = b.data;
  }

  // Round 1: set a=10, add c="r1", del b and gone. Fast reads it; burst does NOT read yet.
  snap = { keep: "v0", a: 10, c: "r1" };
  events.overviewChanged();
  await settle();
  const fastP1 = parseBlock((await itFast.next()).value.toString("utf8"));
  assert.equal(fastP1.event, "overview-patch");

  // Round 2 arrives back-to-back before burst reads:
  // del a (removes from set), set b=20 (removes from del), set c="r2" (overrides set), add d=4.
  snap = { keep: "v0", b: 20, c: "r2", d: 4 };
  events.overviewChanged();
  await settle();
  const fastP2 = parseBlock((await itFast.next()).value.toString("utf8"));
  assert.equal(fastP2.event, "overview-patch");

  // Burst reads a single merged overview-patch (NOT full overview) with round 2's id.
  const burstMerged = parseBlock((await itBurst.next()).value.toString("utf8"));
  assert.equal(burstMerged.event, "overview-patch", "back-to-back patches must merge instead of upgrading to full overview");
  const seq1 = Number(fastP1.id!.split(".")[1]);
  const seq2 = Number(fastP2.id!.split(".")[1]);
  const seqBurst = Number(burstMerged.id!.split(".")[1]);
  assert.ok(seq2 > seq1 && seqBurst >= seq2, `expected merged patch to carry round 2 id (${seqBurst} vs ${seq1}/${seq2})`);

  // Applying merged patch to baseline must equal applying P1 then P2 step-by-step (ignoring device tag).
  const stepped = applyPatch(applyPatch(baseFast, fastP1.data), fastP2.data);
  const merged = applyPatch(baseBurst, burstMerged.data);
  delete stepped.device;
  delete merged.device;
  assert.deepEqual(merged, stepped);
  assert.deepEqual(merged, { keep: "v0", b: 20, c: "r2", d: 4 });
  assert.deepEqual(burstMerged.data.del, ["a", "gone"]);
  assert.deepEqual(burstMerged.data.set, { b: 20, c: "r2", d: 4 });

  await itFast.return?.();
  await itBurst.return?.();
});

test("workload SSE emits on real running/turn/job transitions coalesced to 60s and ignores non-running mutations", async () => {
  const time = testClock();
  const store = Store.open(":memory:");
  try {
    const readers: any = {
      read: async (op: string, args: any) => {
        if (op === "summary") return JSON.stringify({ key: args.key });
        if (op === "sharedOf") return JSON.stringify({ rows: [], scope: null });
        if (op === "job") return JSON.stringify({ id: args.id, session: "k1", state: "running" });
        throw new Error(op);
      },
    };
    const events = new Events({
      readers,
      said: (_thread, entries) => entries.map((e) => ({ n: e.n, text: "hi" })),
      subscribe: (l) => store.subscribe(l),
      host: async () => ({ cpu: 1 }),
      jobLog: () => null,
      logNow: async () => null,
      sessionExists: () => true,
      clock: time.clock,
    });
    const stream = await opened(events);
    const workloads = () => stream.got.filter((e) => e.event === "workload").length;
    try {
      store.insertSession({ key: "k1", connect: "chat", runtime: "claude", profile: "cc", workspace: "/w/k1", token: "k1", createdAt: 1, lastActiveAt: 1 });

      // Non-running mutations must not emit workload events.
      store.setRunning("k1", false); // idempotent (already false)
      store.startTurn("t-title", "k1", "title");
      store.endTurn("t-title", "ok", null, null, null);
      store.insertJob({ id: "j-idle", sessionKey: "k1", name: "idle", command: "true", cwd: "/w", port: null, token: "tok-idle", state: "exited", pgid: null, exitCode: 0, startedAt: 1, endedAt: 2, restarts: 0, log: "/tmp/j-idle.log", watch: false });
      store.addJobNotice("j-idle", "still thinking");
      store.jobEnded("j-idle", "exited", 0); // already exited
      await settle();
      assert.equal(workloads(), 0, "idempotent/title/notice mutations must not emit workload SSE");

      // First real transition emits immediately; subsequent burst within 60s coalesces into one trailing event at +60s.
      store.setRunning("k1", true);
      await settle();
      assert.equal(workloads(), 1, "first running transition emits workload SSE immediately");

      store.startTurn("t-1", "k1", "message");
      store.endTurn("t-1", "ok", null, null, null);
      store.setRunning("k1", false);
      store.insertJob({ id: "j-run", sessionKey: "k1", name: "run", command: "sleep 1", cwd: "/w", port: null, token: "tok-run", state: "running", pgid: 42, exitCode: null, startedAt: 10, endedAt: null, restarts: 0, log: "/tmp/j-run.log", watch: false });
      store.jobEnded("j-run", "exited", 0);
      store.clearEndedJobs("k1");
      await settle();
      assert.equal(workloads(), 1, "burst of transitions within 60s must stay coalesced");

      await time.adjust(59_000);
      await settle();
      assert.equal(workloads(), 1, "coalesced trailing workload SSE must not fire before 60s");

      await time.adjust(1_000);
      await settle();
      assert.equal(workloads(), 2, "coalesced trailing workload SSE fires at +60s");

      await time.adjust(61_000);
      await settle();
      assert.equal(workloads(), 2, "quiet interval emits no extra workload SSE");

      store.setRunning("k1", true);
      await settle();
      assert.equal(workloads(), 3, "transition after 60s quiet emits immediately again");
    } finally {
      await stream.close();
      await events.handOver();
    }
  } finally {
    store.close();
  }
});

test("profiles checkedAt-only changes are suppressed; profilePatch=1 emits per-profile profilesPatch while legacy overviewPatch=1 emits set.profiles", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const state: any = {
    counts: { running: 1 },
    profiles: [
      { id: "p1", name: "alpha", check: { state: "ok", checkedAt: 900 }, quota: { state: "ok", checkedAt: 1000, windows: [{ label: "5h", usedPercent: 10 }] } },
      { id: "p2", name: "beta", check: { state: "ok", checkedAt: 900 }, quota: { state: "ok", checkedAt: 1000, windows: [{ label: "5h", usedPercent: 20 }] } },
      { id: "p3", name: "gamma", check: { state: "ok", checkedAt: 900 }, quota: { state: "ok", checkedAt: 1000, windows: [{ label: "5h", usedPercent: 30 }] } },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });

  const itemPatchStream = reader((await events.open({ ...viewer("a@x"), device: "d-item" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  const legacyPatchStream = reader((await events.open({ ...viewer("a@x"), device: "d-legacy" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: false })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    assert.equal(itemPatchStream.got.filter((e) => e.event === "overview").length, 1);
    assert.equal(legacyPatchStream.got.filter((e) => e.event === "overview").length, 1);
    // Raw initial overview retains real checkedAt timestamps (not stripped).
    assert.equal(itemPatchStream.got.find((e) => e.event === "overview")!.data.profiles[0].quota.checkedAt, 1000);

    // 1. Only check.checkedAt / quota.checkedAt change (without flipping quota > check precedence) -> suppressed on both streams.
    state.profiles[0].check.checkedAt = 1900;
    state.profiles[0].quota.checkedAt = 2000;
    state.profiles[1].quota.checkedAt = 2500;
    events.overviewChanged();
    await settle();
    assert.equal(itemPatchStream.got.filter((e) => e.event === "overview-patch").length, 0, "checkedAt-only change must not emit overview-patch");
    assert.equal(legacyPatchStream.got.filter((e) => e.event === "overview-patch").length, 0);

    // 2. Single profile quota content changes -> profilePatch=1 sends profilesPatch.set with 1 item; legacy receives full set.profiles.
    state.profiles[1].quota.windows[0].usedPercent = 45;
    state.profiles[1].quota.checkedAt = 3000;
    events.overviewChanged();
    await settle();
    const itemPatches = itemPatchStream.got.filter((e) => e.event === "overview-patch");
    const legacyPatches = legacyPatchStream.got.filter((e) => e.event === "overview-patch");
    assert.equal(itemPatches.length, 1);
    assert.equal(legacyPatches.length, 1);
    assert.equal("profiles" in (itemPatches[0]!.data.set ?? {}), false, "profilePatch=1 must omit set.profiles");
    assert.deepEqual(itemPatches[0]!.data.profilesPatch, { set: [state.profiles[1]] });
    assert.equal(legacyPatches[0]!.data.profilesPatch, undefined, "legacy overviewPatch=1 must not receive profilesPatch");
    assert.deepEqual(legacyPatches[0]!.data.set.profiles, state.profiles);
    assert.ok(JSON.stringify(itemPatches[0]!.data).length < JSON.stringify(legacyPatches[0]!.data).length, "profilesPatch payload must be smaller than full profiles array");

    // 3. Adding a profile falls back to set.profiles on both streams.
    state.profiles.push({ id: "p4", name: "delta", check: { state: "ok", checkedAt: 4000 } });
    events.overviewChanged();
    await settle();
    const itemAfterAdd = itemPatchStream.got.filter((e) => e.event === "overview-patch").at(-1)!.data;
    assert.equal(itemAfterAdd.profilesPatch, undefined, "profile addition must fall back to set.profiles");
    assert.equal(itemAfterAdd.set.profiles.length, 4);

    // 4. Reordering profiles falls back to set.profiles.
    state.profiles.reverse();
    events.overviewChanged();
    await settle();
    const itemAfterReorder = itemPatchStream.got.filter((e) => e.event === "overview-patch").at(-1)!.data;
    assert.equal(itemAfterReorder.profilesPatch, undefined, "profile reorder must fall back to set.profiles");
    assert.equal(itemAfterReorder.set.profiles[0].id, "p4");

    // 5. Removing a profile falls back to set.profiles.
    state.profiles.pop();
    events.overviewChanged();
    await settle();
    const itemAfterRemove = itemPatchStream.got.filter((e) => e.event === "overview-patch").at(-1)!.data;
    assert.equal(itemAfterRemove.profilesPatch, undefined, "profile removal must fall back to set.profiles");
    assert.equal(itemAfterRemove.set.profiles.length, 3);
  } finally {
    await itemPatchStream.close();
    await legacyPatchStream.close();
  }
});

test("overview profile edits replace the first matching row, or reject the whole frame", () => {
  const profiles = [null, [], { id: "a" }, { id: "a", v: 2 }, { id: "b" }];
  const prev = JSON.stringify({ set: { profiles, z: 1 }, del: ["y"] });
  const merge = (...set: unknown[]) => mergeOverviewPatchJson(prev, JSON.stringify({ profilesPatch: { set } }));
  assert.equal(merge({ id: "b" }, { id: "a", v: 3 }, { id: "a", v: 4 }),
    JSON.stringify({ set: { profiles: [null, [], { id: "a", v: 4 }, { id: "a", v: 2 }, { id: "b" }], z: 1 }, del: ["y"] }));
  for (const bad of [null, [], {}, { id: 1 }, { id: "" }, { id: "missing" }]) {
    assert.equal(merge({ id: "a", v: 5 }, bad), null);
  }
  assert.equal(mergeOverviewPatchJson(prev, JSON.stringify({ del: ["profiles"], profilesPatch: { set: [{ id: "a" }] } })), null);
});

test("back-to-back profilesPatch events merge by id, fold into set.profiles, and clear on set.profiles/del.profiles", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  let snap: any = {
    counts: { running: 0 },
    profiles: [
      { id: "p1", name: "alpha", quota: { state: "ok", windows: [{ usedPercent: 10 }] } },
      { id: "p2", name: "beta", quota: { state: "ok", windows: [{ usedPercent: 20 }] } },
      { id: "p3", name: "gamma", quota: { state: "ok", windows: [{ usedPercent: 30 }] } },
    ],
  };
  events.follow({ overview: async () => structuredClone(snap) });

  const itBurst = ((await events.open({ ...viewer("a@x"), device: "d-burst" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const parseBlock = (chunk: string) => {
    let event = "";
    let data = "";
    for (const line of chunk.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data = line.slice(6);
    }
    return { event, data: data ? JSON.parse(data) : null };
  };
  try {
    events.overviewChanged();
    await settle();
    for (let i = 0; i < 4; i++) {
      const f = parseBlock((await itBurst.next()).value.toString("utf8"));
      if (f.event === "overview") break;
    }

    // Two back-to-back single-profile updates queued before burst reads: must merge into one profilesPatch with p1(latest) + p2.
    snap.profiles[0].quota.windows[0].usedPercent = 15;
    events.overviewChanged();
    await settle();
    snap.profiles[1].quota.windows[0].usedPercent = 25;
    events.overviewChanged();
    await settle();
    snap.profiles[0].quota.windows[0].usedPercent = 18;
    events.overviewChanged();
    await settle();

    const merged = parseBlock((await itBurst.next()).value.toString("utf8"));
    assert.equal(merged.event, "overview-patch");
    assert.equal("profiles" in (merged.data.set ?? {}), false);
    assert.deepEqual(
      merged.data.profilesPatch.set.map((p: any) => [p.id, p.quota.windows[0].usedPercent]),
      [
        ["p1", 18],
        ["p2", 25],
      ],
    );

    // Next: a full profiles addition followed by a single-profile patch before reading -> folds into set.profiles with no profilesPatch.
    snap.profiles.push({ id: "p4", name: "delta", quota: { state: "ok", windows: [{ usedPercent: 40 }] } });
    events.overviewChanged();
    await settle();
    snap.profiles[3].quota.windows[0].usedPercent = 42;
    events.overviewChanged();
    await settle();

    const folded = parseBlock((await itBurst.next()).value.toString("utf8"));
    assert.equal(folded.event, "overview-patch");
    assert.equal(folded.data.profilesPatch, undefined);
    assert.equal(folded.data.set.profiles.length, 4);
    assert.equal(folded.data.set.profiles[3].quota.windows[0].usedPercent, 42);
  } finally {
    await itBurst.return?.();
  }
});

test("profilePatch falls back to set.profiles on visibility field change and preserves quota.checkedAt > check.checkedAt flip", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const state: any = {
    counts: { running: 1 },
    profiles: [
      { id: "p1", runtime: "claude", check: { state: "ok", plan: "Pro", checkedAt: 200 }, quota: { state: "ok", plan: "Max", checkedAt: 100 } },
      { id: "p2", runtime: "claude", check: { state: "ok", checkedAt: 200 }, quota: { state: "ok", checkedAt: 200 } },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = reader((await events.open({ ...viewer("a@x"), device: "d-vis" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview").length, 1);

    // 1. quota.checkedAt crosses check.checkedAt (100 -> 300 > 200) -> emits profilesPatch once; 300 -> 400 stays silent.
    state.profiles[0].quota.checkedAt = 300;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 1, "crossing quota.checkedAt > check.checkedAt must emit");
    assert.equal(stream.got.filter((e) => e.event === "overview-patch")[0]!.data.profilesPatch.set[0].id, "p1");

    state.profiles[0].quota.checkedAt = 400;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 1, "subsequent checkedAt tick within same hour stays silent");

    // 1b. Crossing an hour boundary (3_600_000) emits profilesPatch once to wake profilePace; next tick in new hour stays silent.
    state.profiles[0].quota.checkedAt = 3_600_400;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 2, "hour-crossing quota.checkedAt emits profilesPatch once");
    assert.equal(stream.got.filter((e) => e.event === "overview-patch")[1]!.data.profilesPatch.set[0].id, "p1");

    state.profiles[0].quota.checkedAt = 3_600_900;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 2, "subsequent tick in new hour stays silent");

    // 2. Same-ID runtime change (claude -> hermes) must fall back to set.profiles (not profilesPatch).
    state.profiles[0].runtime = "hermes";
    events.overviewChanged();
    await settle();
    const afterVis = stream.got.filter((e) => e.event === "overview-patch").at(-1)!.data;
    assert.equal(afterVis.profilesPatch, undefined, "visibility field change must fall back to set.profiles");
    assert.equal(afterVis.set.profiles.length, 2);
    assert.equal(afterVis.set.profiles[0].runtime, "hermes");
  } finally {
    await stream.close();
  }
});

test("__quotaNewer only flips when check.plan and quota.plan are distinct non-empty strings", async () => {
  const makeState = (checkPlan: unknown, quotaPlan: unknown, checkAt: number, quotaAt: number, hasCheckPlan: boolean, hasQuotaPlan: boolean) => {
    const check: Record<string, unknown> = { state: "ok", checkedAt: checkAt };
    const quota: Record<string, unknown> = { state: "ok", checkedAt: quotaAt };
    if (hasCheckPlan) check.plan = checkPlan;
    if (hasQuotaPlan) quota.plan = quotaPlan;
    return { profiles: [{ id: "p1", runtime: "claude", check, quota }, { id: "p2", runtime: "claude" }] };
  };
  const silentCases: Array<[string, boolean, unknown, boolean, unknown]> = [
    ["identical", true, "max_20x", true, "max_20x"],
    ["trimmed identical", true, " max_20x ", true, "max_20x"],
    ["ascii ws identical", true, " \t\r\npro\n ", true, "pro"],
    ["both missing", false, undefined, false, undefined],
    ["check missing", false, undefined, true, "max_20x"],
    ["quota missing", true, "max_20x", false, undefined],
    ["check empty", true, "", true, "max_20x"],
    ["quota empty", true, "max_20x", true, ""],
    ["check whitespace", true, "   ", true, "max_20x"],
    ["quota whitespace", true, "max_20x", true, "   "],
    ["check null", true, null, true, "max_20x"],
    ["quota number", true, "max_20x", true, 123],
    ["check bool", true, true, true, "max_20x"],
    ["quota array", true, "max_20x", true, ["max_20x"]],
  ];
  for (const [label, hasC, cPlan, hasQ, qPlan] of silentCases) {
    const s1 = makeState(cPlan, qPlan, 200, 100, hasC, hasQ);
    const s2 = makeState(cPlan, qPlan, 200, 300, hasC, hasQ);
    const s3 = makeState(cPlan, qPlan, 200, 50, hasC, hasQ);
    const c1 = overviewComparable(s1);
    const c2 = overviewComparable(s2);
    const c3 = overviewComparable(s3);
    assert.equal(Object.hasOwn(JSON.parse(c1).profiles[0], "__quotaNewer"), false, `${label}: before omits __quotaNewer`);
    assert.equal(Object.hasOwn(JSON.parse(c2).profiles[0], "__quotaNewer"), false, `${label}: after omits __quotaNewer`);
    assert.equal(Object.hasOwn(JSON.parse(c3).profiles[0], "__quotaNewer"), false, `${label}: back omits __quotaNewer`);
    assert.equal(c1, c2, `${label}: normalized before==after`);
    assert.equal(c2, c3, `${label}: normalized after==back`);
    const { events } = setup(testClock().clock);
    let current = s1;
    events.follow({ overview: async () => structuredClone(current) });
    const stream = reader((await events.open({ ...viewer("lin@example.com"), device: "d-qn" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
    try {
      events.overviewChanged();
      await settle();
      for (const next of [s2, s3]) {
        current = next;
        events.overviewChanged();
        await settle();
        assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 0, `${label}: must not emit overview-patch`);
      }
    } finally {
      await stream.close();
    }
  }
  const distinctCases: Array<[string, string, string]> = [
    ["Pro vs Max", "Pro", "Max"],
    ["case-sensitive pro vs Pro", "pro", "Pro"],
    ["unicode nbsp pro vs \\u00a0pro", "pro", "\u00a0pro"],
    ["unicode nbsp-only check", "\u00a0", "pro"],
  ];
  for (const [label, cPlan, qPlan] of distinctCases) {
    const s1 = makeState(cPlan, qPlan, 200, 100, true, true);
    const s2 = makeState(cPlan, qPlan, 200, 300, true, true);
    const s3 = makeState(cPlan, qPlan, 200, 50, true, true);
    assert.equal(JSON.parse(overviewComparable(s1)).profiles[0].__quotaNewer, false, `${label}: before false`);
    assert.equal(JSON.parse(overviewComparable(s2)).profiles[0].__quotaNewer, true, `${label}: after true`);
    assert.equal(JSON.parse(overviewComparable(s3)).profiles[0].__quotaNewer, false, `${label}: back false`);
    const { events } = setup(testClock().clock);
    let current = s1;
    events.follow({ overview: async () => structuredClone(current) });
    const stream = reader((await events.open({ ...viewer("lin@example.com"), device: "d-qn" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
    try {
      events.overviewChanged();
      await settle();
      current = s2;
      events.overviewChanged();
      await settle();
      const first = stream.got.filter((e) => e.event === "overview-patch");
      assert.equal(first.length, 1, `${label}: qa>ca emits overview-patch`);
      assert.equal(first[0]!.data.profilesPatch?.set?.[0]?.id, "p1", `${label}: qa>ca emits profilesPatch`);
      current = s3;
      events.overviewChanged();
      await settle();
      const second = stream.got.filter((e) => e.event === "overview-patch");
      assert.equal(second.length, 2, `${label}: qa<ca emits overview-patch`);
      assert.equal(second[1]!.data.profilesPatch?.set?.[0]?.id, "p1", `${label}: qa<ca emits profilesPatch`);
    } finally {
      await stream.close();
    }
  }
});

test("first check.checkedAt transitions (0/absent <-> nonzero) emit profilesPatch while nonzero ticks stay silent", async () => {
  const mk = (checkAt: number | undefined, quotaAt: number) => ({
    profiles: [
      {
        id: "p1",
        runtime: "claude",
        check: checkAt === undefined ? { state: "ok" } : { state: "ok", checkedAt: checkAt },
        quota: { state: "ok", checkedAt: quotaAt },
      },
      { id: "p2", runtime: "claude" },
    ],
  });
  const sAbsent = mk(undefined, 100);
  const sZero = mk(0, 100);
  const s200 = mk(200, 100);
  const s300 = mk(300, 100);
  const s300q350 = mk(300, 350);
  assert.equal(overviewComparable(sAbsent), overviewComparable(sZero), "absent == 0");
  assert.notEqual(overviewComparable(sZero), overviewComparable(s200), "0 != 200");
  assert.notEqual(overviewComparable(sAbsent), overviewComparable(s200), "absent != 200");
  assert.notEqual(overviewComparable(s200), overviewComparable(sZero), "200 != 0");
  assert.equal(overviewComparable(s200), overviewComparable(s300), "200 == 300");
  assert.equal(overviewComparable(s300), overviewComparable(s300q350), "300 + quota 100->350 same hour equal");

  const { events } = setup(testClock().clock);
  let current = sAbsent;
  events.follow({ overview: async () => structuredClone(current) });
  const stream = reader((await events.open({ ...viewer("lin@example.com"), device: "d-fc" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    const steps: Array<[string, typeof sAbsent, number]> = [
      ["absent -> 0 silent", sZero, 0],
      ["0 -> 200 emits", s200, 1],
      ["200 -> 300 silent", s300, 1],
      ["quota 100 -> 350 same hour silent", s300q350, 1],
      ["200 -> 0 emits", sZero, 2],
      ["0 -> absent silent", sAbsent, 2],
      ["absent -> 200 emits", s200, 3],
    ];
    for (const [label, next, want] of steps) {
      current = next;
      events.overviewChanged();
      await settle();
      const patches = stream.got.filter((e) => e.event === "overview-patch");
      assert.equal(patches.length, want, label);
      if (want > 0) assert.equal(patches[want - 1]!.data.profilesPatch?.set?.[0]?.id, "p1", `${label}: profilesPatch`);
    }
  } finally {
    await stream.close();
  }
});

test("profilePatch compares quota.seenAt by hour and sends exact turn readings", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const quota: { state: string; checkedAt?: number; seenAt?: number | null; windows: { usedPercent: number }[] } = {
    state: "ok", checkedAt: 100, seenAt: 100, windows: [{ usedPercent: 10 }],
  };
  const profile = { id: "p1", runtime: "claude", quota };
  const state = { profiles: [profile, { id: "p2", runtime: "claude" }] };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = reader((await events.open({ ...viewer("a@x"), device: "d-seen" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  const refresh = async (emit: boolean) => {
    const start = stream.got.length;
    events.overviewChanged();
    await settle();
    const changes = stream.got.slice(start).filter((e) => e.event === "overview" || e.event === "overview-patch");
    assert.deepEqual(changes.map((e) => e.event), emit ? ["overview-patch"] : []);
    if (emit) assert.deepEqual(changes[0]!.data.profilesPatch.set, [profile]);
  };
  try {
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview").length, 1);
    quota.checkedAt = quota.seenAt = 200;
    await refresh(false);
    quota.seenAt = 3_600_200;
    await refresh(true);
    quota.seenAt++;
    await refresh(false);
    quota.windows[0]!.usedPercent++;
    quota.seenAt++;
    await refresh(true);
    delete quota.seenAt;
    await refresh(true);
    quota.seenAt = null;
    await refresh(false);
    quota.seenAt = 3_600_203;
    await refresh(true);
    delete quota.checkedAt;
    await refresh(true);
    quota.seenAt++;
    await refresh(false);
    quota.seenAt += 3_600_000;
    await refresh(true);
  } finally {
    await stream.close();
  }
});

test("overview comparable normalization suppresses sub-minute resetsAt/expiry jitter and emits real shifts", async () => {
  const time = testClock();
  const boundaryT = 1_800_000_600_000;
  await time.adjust(boundaryT - 300_000);
  const { events } = setup(time.clock);
  const state: any = {
    counts: { running: 0 },
    profiles: [
      {
        id: "p1",
        runtime: "claude",
        quota: {
          state: "ok",
          checkedAt: boundaryT - 300_000,
          windows: [{ label: "每周", usedPercent: 100, resetsAt: 1_796_853_599_590 }],
          scoped: [{ label: "每周 · Fable", usedPercent: 100, resetsAt: 1_796_853_599_590 }],
          resetExpiries: [1_798_265_880_297],
          resets: [{ id: "r1", kind: "weekly", left: 1, expiries: [1_798_265_880_297], usable: true }],
        },
      },
      {
        id: "p2",
        runtime: "claude",
        quota: {
          state: "ok",
          windows: [{ label: "5 小时", usedPercent: 10, resetsAt: 1_796_745_599_771 }],
        },
      },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = reader((await events.open({ ...viewer("a@x"), device: "d-jitter" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview").length, 1);

    // 1. Sub-minute jitter on windows/scoped/resetExpiries/resets[].expiries (both with and without quota.checkedAt) -> suppressed.
    state.profiles[0].quota.checkedAt = boundaryT - 290_000;
    state.profiles[0].quota.windows[0].resetsAt = 1_796_853_600_504;
    state.profiles[0].quota.scoped[0].resetsAt = 1_796_853_600_504;
    state.profiles[0].quota.resetExpiries = [1_798_265_879_810];
    state.profiles[0].quota.resets[0].expiries = [1_798_265_879_810];
    state.profiles[1].quota.windows[0].resetsAt = 1_796_745_600_220;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 0, "sub-minute resetsAt/expiry jitter must be suppressed");

    // 2. Real +5h shift on p1 -> emits profilesPatch with exact raw ms preserved.
    state.profiles[0].quota.windows[0].resetsAt = 1_796_871_600_123;
    events.overviewChanged();
    await settle();
    const patches = stream.got.filter((e) => e.event === "overview-patch");
    assert.equal(patches.length, 1, "real resetsAt shift must emit profilesPatch");
    assert.equal(patches[0]!.data.profilesPatch.set.length, 1);
    assert.equal(patches[0]!.data.profilesPatch.set[0].id, "p1");
    assert.equal(patches[0]!.data.profilesPatch.set[0].quota.windows[0].resetsAt, 1_796_871_600_123);

    // 3. Sentinel transition 0 vs null vs positive emits.
    state.profiles[1].quota.windows[0].resetsAt = 0;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 2, "positive -> 0 resetsAt must emit");

    state.profiles[1].quota.windows[0].resetsAt = null;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 3, "0 -> null resetsAt must emit");

    // 4. Expiry-boundary crossing across fixed clock t: even when baseline was memoized 5m earlier, a full window whose
    // resetsAt shifts from t - 410ms to t + 504ms (or t - 29s to t + 29s) MUST emit profilesPatch with exact ms.
    state.profiles[0].quota.checkedAt = boundaryT - 300_000;
    state.profiles[0].quota.windows[0].resetsAt = boundaryT - 410;
    events.overviewChanged();
    await settle();
    const beforeBoundaryCount = stream.got.filter((e) => e.event === "overview-patch").length;

    await time.adjust(300_000); // clock now at boundaryT
    assert.equal(time.clock.currentTimeMillisUnsafe(), boundaryT);
    state.profiles[0].quota.checkedAt = boundaryT;
    state.profiles[0].quota.windows[0].resetsAt = boundaryT + 504;
    events.overviewChanged();
    await settle();
    const afterCross1 = stream.got.filter((e) => e.event === "overview-patch");
    assert.equal(afterCross1.length, beforeBoundaryCount + 1, "t-410ms -> t+504ms across now must emit SSE patch");
    assert.equal(afterCross1.at(-1)!.data.profilesPatch.set[0].quota.windows[0].resetsAt, boundaryT + 504);

    state.profiles[0].quota.windows[0].resetsAt = boundaryT - 29_000;
    events.overviewChanged();
    await settle();
    const before29Count = stream.got.filter((e) => e.event === "overview-patch").length;
    state.profiles[0].quota.windows[0].resetsAt = boundaryT + 29_000;
    events.overviewChanged();
    await settle();
    const afterCross2 = stream.got.filter((e) => e.event === "overview-patch");
    assert.equal(afterCross2.length, before29Count + 1, "t-29s -> t+29s across now must emit SSE patch");
    assert.equal(afterCross2.at(-1)!.data.profilesPatch.set[0].quota.windows[0].resetsAt, boundaryT + 29_000);
  } finally {
    await stream.close();
  }
});

test("unchanged profile resetsAt never re-emits when wall clock crosses t-60s, t, and t+60.001s", async () => {
  const time = testClock();
  const targetT = 1_800_000_600_000;
  await time.adjust(targetT - 300_000); // t - 5m
  const { events } = setup(time.clock);
  const state: any = {
    counts: { running: 0 },
    profiles: [
      {
        id: "p1",
        runtime: "claude",
        quota: {
          state: "ok",
          checkedAt: targetT - 300_000,
          windows: [{ label: "5 小时", usedPercent: 100, resetsAt: targetT }],
        },
      },
      {
        id: "p2",
        runtime: "claude",
        quota: {
          state: "ok",
          checkedAt: targetT - 300_000,
          windows: [{ label: "5 小时", usedPercent: 20, resetsAt: targetT + 3_600_000 }],
        },
      },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const stream = reader((await events.open({ ...viewer("a@x"), device: "d-stable" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview").length, 1);

    // Advance clock to t - 60s, t, and t + 60.001s with byte-identical overview: 0 patches at every step.
    await time.adjust(240_000); // t - 60s
    assert.equal(time.clock.currentTimeMillisUnsafe(), targetT - 60_000);
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 0, "t - 60s must emit 0 patches");

    await time.adjust(60_000); // t
    assert.equal(time.clock.currentTimeMillisUnsafe(), targetT);
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 0, "t must emit 0 patches");

    await time.adjust(60_001); // t + 60.001s
    assert.equal(time.clock.currentTimeMillisUnsafe(), targetT + 60_001);
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 0, "t + 60.001s must emit 0 patches");

    // Also verify suppressed far-future jitter (t2 - 410 -> t2 + 504 at t2 - 2m) still emits once clock reaches t2.
    const t2 = targetT + 600_000;
    state.profiles[0].quota.windows[0].resetsAt = t2 - 410;
    events.overviewChanged();
    await settle();
    const afterBaseline2 = stream.got.filter((e) => e.event === "overview-patch").length;
    assert.equal(afterBaseline2, 1);

    await time.adjust(t2 - 120_000 - time.clock.currentTimeMillisUnsafe()); // t2 - 2m
    state.profiles[0].quota.windows[0].resetsAt = t2 + 504;
    events.overviewChanged();
    await settle();
    assert.equal(stream.got.filter((e) => e.event === "overview-patch").length, 1, "jitter at t2 - 2m stays suppressed");

    await time.adjust(120_000); // now = t2; client still holds t2 - 410 while server holds t2 + 504
    events.overviewChanged();
    await settle();
    const afterReEval = stream.got.filter((e) => e.event === "overview-patch");
    assert.equal(afterReEval.length, 2, "client-held t2-410 vs server t2+504 must emit once clock reaches t2");
    assert.equal(afterReEval.at(-1)!.data.profilesPatch.set[0].quota.windows[0].resetsAt, t2 + 504);
  } finally {
    await stream.close();
  }
});

test("baseline profileStamps track actually delivered frames: partial profilesPatch emits p1 at t while full set.profiles emits 0 at t", async () => {
  const time = testClock();
  const targetT = 1_800_000_600_000;
  await time.adjust(targetT - 300_000); // t - 5m
  const { events } = setup(time.clock);
  const state: any = {
    counts: { running: 0 },
    profiles: [
      {
        id: "p1",
        runtime: "claude",
        quota: { state: "ok", checkedAt: targetT - 300_000, windows: [{ label: "5 小时", usedPercent: 100, resetsAt: targetT - 410 }] },
      },
      {
        id: "p2",
        runtime: "claude",
        quota: { state: "ok", checkedAt: targetT - 300_000, windows: [{ label: "5 小时", usedPercent: 20, resetsAt: targetT + 3_600_000 }] },
      },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const partialStream = reader((await events.open({ ...viewer("a@x"), device: "d-partial" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  const fullPatchStream = reader((await events.open({ ...viewer("a@x"), device: "d-fullpatch" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: false })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    assert.equal(partialStream.got.filter((e) => e.event === "overview").length, 1);
    assert.equal(fullPatchStream.got.filter((e) => e.event === "overview").length, 1);

    // At t - 2m: p1 jitters to t + 504 while p2.usedPercent changes to 45.
    // partialStream receives only p2 via profilesPatch; fullPatchStream receives full set.profiles with p1(t+504).
    await time.adjust(180_000); // t - 2m
    state.profiles[0].quota.windows[0].resetsAt = targetT + 504;
    state.profiles[1].quota.windows[0].usedPercent = 45;
    events.overviewChanged();
    await settle();
    const partial1 = partialStream.got.filter((e) => e.event === "overview-patch");
    const full1 = fullPatchStream.got.filter((e) => e.event === "overview-patch");
    assert.equal(partial1.length, 1);
    assert.deepEqual(partial1[0]!.data.profilesPatch.set.map((p: any) => p.id), ["p2"]);
    assert.equal(full1.length, 1);
    assert.equal(full1[0]!.data.set.profiles[0].quota.windows[0].resetsAt, targetT + 504);

    // At t: partialStream still holds p1(t-410) -> must emit p1(t+504) once; fullPatchStream already holds p1(t+504) -> 0 frames.
    await time.adjust(120_000); // t
    assert.equal(time.clock.currentTimeMillisUnsafe(), targetT);
    events.overviewChanged();
    await settle();
    const partial2 = partialStream.got.filter((e) => e.event === "overview-patch");
    const full2 = fullPatchStream.got.filter((e) => e.event === "overview-patch");
    assert.equal(partial2.length, 2, "partial profilesPatch device must receive p1 expiry fix at t");
    assert.deepEqual(partial2[1]!.data.profilesPatch.set.map((p: any) => p.id), ["p1"]);
    assert.equal(partial2[1]!.data.profilesPatch.set[0].quota.windows[0].resetsAt, targetT + 504);
    assert.equal(full2.length, 1, "full set.profiles device already received p1(t+504) and must emit 0 frames at t");
  } finally {
    await partialStream.close();
    await fullPatchStream.close();
  }
});

test("mixed profilePatch=1 and profilePatch=0 streams on the same device share one consistent baseline across bounce-back at t", async () => {
  const time = testClock();
  const targetT = 1_800_000_600_000;
  await time.adjust(targetT - 300_000); // t - 5m
  const { events } = setup(time.clock);
  const state: any = {
    counts: { running: 0 },
    profiles: [
      {
        id: "p1",
        runtime: "claude",
        quota: { state: "ok", checkedAt: targetT - 300_000, windows: [{ label: "5 小时", usedPercent: 100, resetsAt: targetT - 410 }] },
      },
      {
        id: "p2",
        runtime: "claude",
        quota: { state: "ok", checkedAt: targetT - 300_000, windows: [{ label: "5 小时", usedPercent: 20, resetsAt: targetT + 3_600_000 }] },
      },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  // Same viewer AND same device ("d-shared") with both profilePatch=1 and profilePatch=0 open simultaneously.
  const sameViewer = { ...viewer("a@x"), device: "d-shared" };
  const s1 = reader((await events.open(sameViewer, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  const s0 = reader((await events.open(sameViewer, "zh", false, [], [], null, false, [], false, null, { profilePatch: false })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    assert.equal(s1.got.filter((e) => e.event === "overview").length, 1);
    assert.equal(s0.got.filter((e) => e.event === "overview").length, 1);

    // At t - 2m: p1 -> t + 504, p2.usedPercent -> 45. Both streams receive full set.profiles with p1(t+504).
    await time.adjust(180_000);
    state.profiles[0].quota.windows[0].resetsAt = targetT + 504;
    state.profiles[1].quota.windows[0].usedPercent = 45;
    events.overviewChanged();
    await settle();
    const s1p1 = s1.got.filter((e) => e.event === "overview-patch");
    const s0p1 = s0.got.filter((e) => e.event === "overview-patch");
    assert.equal(s1p1.length, 1);
    assert.equal(s0p1.length, 1);
    assert.equal(s1p1[0]!.data.set.profiles[0].quota.windows[0].resetsAt, targetT + 504);
    assert.equal(s0p1[0]!.data.set.profiles[0].quota.windows[0].resetsAt, targetT + 504);

    // At t: provider bounces p1 back to t - 410. Both streams MUST receive the correction to t - 410!
    await time.adjust(120_000);
    assert.equal(time.clock.currentTimeMillisUnsafe(), targetT);
    state.profiles[0].quota.windows[0].resetsAt = targetT - 410;
    events.overviewChanged();
    await settle();
    const s1p2 = s1.got.filter((e) => e.event === "overview-patch");
    const s0p2 = s0.got.filter((e) => e.event === "overview-patch");
    assert.equal(s1p2.length, 2, "profilePatch=1 stream must receive bounce-back to t-410");
    assert.equal(s0p2.length, 2, "profilePatch=0 stream must receive bounce-back to t-410");
    // The profilePatch=1 stream gets the one row, whatever its sibling takes.
    assert.equal(s1p2[1]!.data.set?.profiles, undefined);
    assert.deepEqual(s1p2[1]!.data.profilesPatch.set.map((p: any) => p.id), ["p1"]);
    assert.equal(s1p2[1]!.data.profilesPatch.set[0].quota.windows[0].resetsAt, targetT - 410);
    assert.equal(s0p2[1]!.data.set.profiles[0].quota.windows[0].resetsAt, targetT - 410);
  } finally {
    await s1.close();
    await s0.close();
  }
});

test("mixed full-overview and overviewPatch streams on the same device sync profiles in patch so applied p1.resetsAt matches server", async () => {
  const time = testClock();
  const targetT = 1_800_000_600_000;
  await time.adjust(targetT - 300_000); // t - 5m
  const { events } = setup(time.clock);
  const state: any = {
    modelMakers: ["claude"],
    profiles: [
      {
        id: "p1",
        runtime: "claude",
        quota: { state: "ok", checkedAt: targetT - 300_000, windows: [{ label: "5 小时", usedPercent: 100, resetsAt: targetT - 410 }] },
      },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const sameViewer = { ...viewer("a@x"), device: "d-full-and-patch" };
  const fullStream = reader((await events.open(sameViewer, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  const patchStream = reader((await events.open(sameViewer, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  const applyFrames = (got: readonly { event?: string; data?: any }[]) => {
    let cur: any = null;
    for (const f of got) {
      if (f.event === "overview") cur = structuredClone(f.data);
      else if (f.event === "overview-patch" && cur) {
        if (f.data.set) Object.assign(cur, f.data.set);
        if (f.data.del) for (const k of f.data.del) delete cur[k];
        if (f.data.profilesPatch?.set && Array.isArray(cur.profiles)) {
          const byId = new Map(f.data.profilesPatch.set.map((p: any) => [p.id, p]));
          cur.profiles = cur.profiles.map((p: any) => byId.get(p.id) ?? p);
        }
      }
    }
    return cur;
  };
  try {
    events.overviewChanged();
    await settle();

    // At t - 2m: p1 jitters to t + 504 while only modelMakers changes.
    await time.adjust(180_000);
    state.modelMakers = ["claude", "codex"];
    state.profiles[0].quota.windows[0].resetsAt = targetT + 504;
    events.overviewChanged();
    await settle();

    // At t: refresh without further change; both streams' applied p1.resetsAt MUST equal server (t + 504).
    await time.adjust(120_000);
    events.overviewChanged();
    await settle();
    assert.equal(applyFrames(fullStream.got).profiles[0].quota.windows[0].resetsAt, targetT + 504);
    assert.equal(applyFrames(patchStream.got).profiles[0].quota.windows[0].resetsAt, targetT + 504);
  } finally {
    await fullStream.close();
    await patchStream.close();
  }
});

test("held followers merge in join order, recheck visibility and exclude named listeners", async () => {
  const { events } = setup(testClock().clock);
  const heard: string[] = [];
  const seen: string[] = [];
  let hidden = "b";
  const controllers = new Map<string, AbortController>();
  events.follow({ held: () => [], live: () => () => {} });
  (events as any).deps.seen = (v: { email: string }) => {
    seen.push(v.email);
    return v.email !== hidden;
  };
  const join = async (id: string, spare: string[] | null, running = true) => {
    const controller = new AbortController();
    controllers.set(id, controller);
    const answer = await events.open(viewer(id), "zh", false, [["k", 0, null]], [], null, false, [], running, spare, { signal: controller.signal });
    const stream = answer.body as unknown as { relay(send: (text: string) => void, end: () => void): void };
    stream.relay((text) => {
      if (!text.startsWith("event: live")) return;
      heard.push(id);
      if (id === "a") controllers.get(id)!.abort();
    }, () => {});
  };
  await join("a", ["k", "k"]);
  await join("b", null);
  await join("other", ["elsewhere"]);
  await join("c", ["k"]);
  await join("named", null, false);
  await join("d", null);
  events.heldTold("k", { type: "clear" });
  assert.deepEqual(seen.splice(0), ["a", "b", "c", "d"]);
  assert.deepEqual(heard.splice(0), ["a", "c", "d"]);
  hidden = "d";
  events.heldTold("k", { type: "clear" });
  assert.deepEqual(seen.splice(0), ["b", "c", "d"]);
  assert.deepEqual(heard, ["b", "c"]);
  for (const controller of controllers.values()) controller.abort();
  events.heldTold("k", { type: "clear" });
  assert.deepEqual(seen, []);
});

test("a host sample goes to current subscribers and the first ping listener starts a fresh interval", async () => {
  const time = testClock();
  const pending = Promise.withResolvers<{ cpu: number }>();
  let samples = 0;
  const { events } = setup(time.clock, undefined, undefined, async () => ++samples === 2 ? pending.promise : { cpu: samples });
  const join = async (host: boolean, noping: boolean) => reader(
    (await events.open(viewer("a@x"), "zh", host, [], [], null, false, [], false, null, { noping })).body as AsyncIterable<Buffer>,
  );
  const idle = await join(false, true);
  const first = await join(true, false);
  await settle();
  await time.adjust(10_000);
  await settle();
  assert.equal(samples, 2);
  await first.close();
  const next = await join(true, false);
  pending.resolve({ cpu: 42 });
  await settle();
  assert.deepEqual(first.got.filter((e) => e.event === "host").map((e) => e.data.cpu), [1]);
  assert.deepEqual(next.got.filter((e) => e.event === "host").map((e) => e.data.cpu), [3, 42]);
  const pings = (s: typeof idle) => s.got.filter((e) => e.raw === ": ping\n\n").length;
  await time.adjust(24_999);
  await settle();
  assert.equal(pings(next), 0);
  await time.adjust(1);
  await settle();
  assert.equal(pings(next), 1);
  await next.close();
  const stopped = samples;
  await time.adjust(30_000);
  await settle();
  assert.equal(samples, stopped);
  assert.equal(pings(idle), 0);
  assert.equal(idle.got.some((e) => e.event === "host"), false);
  await idle.close();
});

test("broadcast keeps its snapshot when a stop callback reopens the same device", async () => {
  const { events } = setup(testClock().clock);
  const seen: string[] = [];
  const heard: string[] = [];
  const controllers: AbortController[] = [];
  (events as any).deps.seen = (v: { email: string }) => (seen.push(v.email), true);
  const join = async (id: string, label: string, live = false) => {
    const controller = new AbortController();
    controllers.push(controller);
    const answer = await events.open(viewer(id), "zh", false, live ? [["k", 0, null]] : [], [], null, false, [], false, null, { signal: controller.signal });
    const stream = answer.body as unknown as { relay(send: (text: string) => void, end: () => void): void };
    stream.relay((text) => {
      if (!text.startsWith("event: sample")) return;
      heard.push(label);
      if (id === "a") controllers[1]!.abort();
    }, () => {});
  };
  let reopened: Promise<void> | undefined;
  events.follow({ live: () => () => {
    reopened = join("b", "replacement");
  } });
  await join("a", "first");
  await join("b", "original", true);
  await join("c", "last");
  seen.length = 0;
  events.sendLive("sample", {}, { sees: { session: "k" } });
  await reopened;
  assert.deepEqual(seen.splice(0), ["a", "b", "c"]);
  assert.deepEqual(heard.splice(0), ["first", "last"]);
  controllers[0]!.abort();
  events.sendLive("sample", {}, { sees: { session: "k" } });
  assert.deepEqual(heard, ["last", "replacement"]);
  for (const controller of controllers) controller.abort();
});

test("missed overview waits for the read and catches up only the original streams still connected, in order", async () => {
  const { events, change } = setup(testClock().clock);
  const v = viewer("a@x");
  const witness = reader((await events.open(v, "zh", false, [], [])).body as AsyncIterable<Buffer>);
  change({ type: "thread", id: 3, entries: [{ n: 1 } as any] });
  await settle();
  const since = witness.got.findLast((e) => e.event === "thread")!.id!;
  events.overviewChanged();
  await settle();
  change({ type: "thread", id: 3, entries: [{ n: 2 } as any] });
  await settle();
  const head = witness.got.findLast((e) => e.event === "thread")!.id!;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  events.follow({ overview: async () => {
    started.resolve();
    await release.promise;
    return { running: 0 };
  } });
  const caught: string[] = [];
  const join = async (name: string, cursor: string) => {
    const controller = new AbortController();
    const answer = await events.open(v, "zh", false, [], [], cursor, false, [], false, null, { signal: controller.signal });
    const frames: string[] = [];
    const stream = answer.body as unknown as { relay(send: (text: string) => void, end: () => void): void };
    stream.relay((text) => {
      if (text.includes("\nevent: overview\n")) caught.push(name);
      if (text.startsWith("id: ")) frames.push(text);
    }, () => {});
    return { frames, controller };
  };
  const [first, old, last] = await Promise.all(["first", "old", "last"].map((name) => join(name, since)));
  await given(started.promise, "the resumed streams are waiting for overview");
  old!.controller.abort();
  const fresh = await join("fresh", head);
  assert.deepEqual(caught, []);
  release.resolve();
  await settle();
  assert.deepEqual(caught, ["first", "last"]);
  assert.deepEqual(fresh.frames, []);
  assert.equal(old!.frames.length, 1);
  assert.deepEqual(first!.frames, last!.frames);
  assert.equal(first!.frames.length, 2);
  assert.ok(first!.frames[0]!.startsWith("id: " + head + "\nevent: thread\n"));
  assert.ok(first!.frames[1]!.includes("\nevent: overview\n"));
  const seq = (id: string) => Number(id.split(".")[1]);
  assert.ok(seq(first!.frames[1]!.split("\n")[0]!) > seq(head) && seq(head) > seq(since));
  assert.equal(witness.got.filter((e) => e.event === "overview").length, 1);
  for (const s of [first, last, fresh]) s!.controller.abort();
  await witness.close();
});

test("a long stream backlog keeps every thread in order and moves only the newest full or merged patch to the tail", async () => {
  const { events, change } = setup(testClock().clock);
  let revision = 0;
  events.follow({ overview: async () => ({ counts: { running: revision }, profiles: [{ id: "p" + revision }] }) });
  const controller = new AbortController();
  const answer = await events.open(viewer("a@x"), "zh", false, [], [], null, false, [], false, null, { signal: controller.signal });
  const stream = answer.body as AsyncIterableIterator<Buffer>;
  const take = async () => {
    const item = await stream.next();
    assert.equal(item.done, false);
    return item.value.toString() as string;
  };
  for (let i = 0; i < 3; i++) await given(take(), "opening");
  const ids: number[] = [];
  const parse = (text: string, event: string) => {
    const [id, kind, data] = text.split("\n");
    assert.equal(kind, "event: " + event);
    ids.push(Number(id!.split(".")[1]));
    return JSON.parse(data!.slice(6));
  };
  const burst = async (start: number) => {
    for (let i = start; i < start + 256; i++) {
      change({ type: "thread", id: 9, entries: [{ n: i } as any] });
      if (i % 32 === 31) {
        revision = i;
        events.overviewChanged();
        await settle();
      }
    }
  };
  events.overviewChanged();
  await settle();
  await burst(0);
  await given((async () => {
    for (let i = 0; i < 256; i++) assert.equal(parse(await take(), "thread").entries[0].n, i);
    assert.equal(parse(await take(), "overview").counts.running, 255);
  })(), "the pending full moves past the first burst");
  await burst(256);
  controller.abort();
  await given((async () => {
    for (let i = 256; i < 512; i++) assert.equal(parse(await take(), "thread").entries[0].n, i);
    const patch = parse(await take(), "overview-patch");
    assert.equal(patch.set.counts.running, 511);
    assert.deepEqual(patch.set.profiles, [{ id: "p511" }]);
    assert.equal((await stream.next()).done, true);
  })(), "queued pieces drain after abort");
  assert.ok(ids.every((id, i) => i === 0 || id > ids[i - 1]!));
});

test("overview replacement, failed merge and relay detach leave no pending frame behind", async () => {
  const { events } = setup(testClock().clock);
  const controller = new AbortController();
  const answer = await events.open(viewer("a@x"), "zh", false, [], [], null, false, [], false, null, { signal: controller.signal });
  const stream = answer.body as unknown as AsyncIterableIterator<Buffer> & { relay(send: (text: string) => void, end: () => void): void };
  for (let i = 0; i < 3; i++) await given(stream.next(), "opening");
  // Drive the stream's internal sink to cover combinations the normal patch producer avoids.
  const client = (events as any).clients.values().next().value;
  const patch = (id: number, json: string) => client.rawOverview("patch " + id, false, json, "r." + id);
  client.rawOverview("full 1", true);
  patch(2, '{"set":{"a":1}}');
  client.raw("middle");
  client.rawOverview("full 3", true);
  assert.equal(client.hasPendingFullOverview(), true);
  assert.equal((await given(stream.next(), "middle")).value.toString(), "middle");
  assert.equal((await given(stream.next(), "latest full")).value.toString(), "full 3");
  assert.equal(client.hasPendingFullOverview(), false);
  patch(4, "invalid");
  patch(5, '{"set":{"a":2}}');
  assert.equal((await given(stream.next(), "fallback")).value.toString(), "patch 5");
  patch(6, '{"set":{"b":1}}');
  const expected = Array.from({ length: 512 }, (_, i) => "ordinary " + i);
  for (const text of expected) client.raw(text);
  patch(7, '{"set":{"c":2}}');
  const sent: string[] = [];
  let ends = 0;
  stream.relay((text) => {
    sent.push(text);
    if (sent.length === 1) client.raw("during snapshot");
  }, () => ends++);
  assert.deepEqual(sent, [...expected, 'id: r.7\nevent: overview-patch\ndata: {"set":{"b":1,"c":2}}\n\n']);
  assert.equal((await given(stream.next(), "reentrant piece")).value.toString(), "during snapshot");
  client.rawOverview("direct full", true);
  patch(8, '{"set":{"d":3}}');
  assert.deepEqual(sent.slice(-2), ["direct full", "patch 8"]);
  assert.equal(client.hasPendingFullOverview(), false);
  const waiting = stream.next();
  controller.abort();
  await stream.return!();
  assert.equal((await given(waiting, "abort wakes the reader")).done, true);
  assert.equal(ends, 1);
});

test("pending patches keep each stream's own profile rows across batches and serialize only the latest frame on relay", async () => {
  const { events } = setup(testClock().clock);
  const open = async () => {
    const answer = await events.open(viewer("a@x"), "zh", false, [], [], null, false, [], false, null);
    const stream = answer.body as unknown as AsyncIterableIterator<Buffer> & { relay(send: (text: string) => void, end: () => void): void };
    for (let i = 0; i < 3; i++) await given(stream.next(), "opening");
    const client = [...(events as any).clients].at(-1);
    return {
      stream,
      patch: (id: number, json: string) => client.rawOverview(frame(id, json), false, json, "r." + id),
      ordinary: (text: string) => client.raw(text),
      read: async () => (await given(stream.next(), "queued piece")).value.toString(),
    };
  };
  const frame = (id: number, json: string) => `id: r.${id}\nevent: overview-patch\ndata: ${json}\n\n`;
  const left = await open();
  const right = await open();
  const base = '{"set":{"z":0,"profiles":[{"id":"a"},{"id":"a","v":2},null,{"id":"b"}]},"del":["q","d"]}';
  for (const side of [left, right]) {
    side.patch(1, base);
    side.patch(2, '{"profilesPatch":{"set":[{"id":"b","v":3}]}}');
    side.ordinary("middle");
  }
  left.patch(3, '{"set":{"q":4},"del":["c"],"profilesPatch":{"set":[{"id":"a","v":4},{"id":"a","v":5}]}}');
  right.patch(3, '{"profilesPatch":{"set":[{"id":"b","v":6}]}}');
  assert.equal(await left.read(), "middle");
  left.patch(4, '{"set":{"a":0}}');
  const sent: string[] = [];
  right.stream.relay((text) => sent.push(text), () => {});
  right.patch(4, '{ "set": {"direct":1} }');
  assert.deepEqual(sent, ["middle",
    frame(3, '{"set":{"profiles":[{"id":"a"},{"id":"a","v":2},null,{"id":"b","v":6}],"z":0},"del":["d","q"]}'),
    frame(4, '{ "set": {"direct":1} }')]);
  assert.equal(await left.read(), frame(4, '{"set":{"a":0,"profiles":[{"id":"a","v":5},{"id":"a","v":2},null,{"id":"b","v":3}],"q":4,"z":0},"del":["c","d"]}'));
  left.patch(5, base);
  assert.equal(await left.read(), frame(5, base));
  await left.stream.return!();
  await right.stream.return!();
});

test("a new profiles array invalidates positions and a failed queued merge restarts with the incoming bytes", async () => {
  const { events } = setup(testClock().clock);
  const answer = await events.open(viewer("a@x"), "zh", false, [], [], null, false, [], false, null);
  const stream = answer.body as unknown as AsyncIterableIterator<Buffer>;
  for (let i = 0; i < 3; i++) await given(stream.next(), "opening");
  const client = (events as any).clients.values().next().value;
  const patch = (id: number, json: string) => client.rawOverview("raw " + id, false, json, "r." + id);
  const read = async () => (await given(stream.next(), "queued patch")).value.toString();
  patch(1, '{"set":{"profiles":[{"id":"a"}]}}');
  patch(2, '{"profilesPatch":{"set":[{"id":"a","v":1}]}}');
  patch(3, '{"set":{"profiles":[{"id":"b"},{"id":"a"}]}}');
  patch(4, '{"profilesPatch":{"set":[{"id":"a","v":2}]}}');
  assert.equal(await read(), 'id: r.4\nevent: overview-patch\ndata: {"set":{"profiles":[{"id":"b"},{"id":"a","v":2}]}}\n\n');
  patch(5, '{"set":{"profiles":[{"id":"a"}]}}');
  patch(6, '{"profilesPatch":{"set":[{"id":"a","v":3}]}}');
  patch(7, '{"profilesPatch":{"set":[{"id":"a"},{"id":"missing"}]}}');
  patch(8, '{"profilesPatch":{"set":[{"id":"c"},{"id":"a","v":4}]}}');
  patch(9, '{"profilesPatch":{"set":[{"id":"missing","v":5}]}}');
  assert.equal(await read(), 'id: r.9\nevent: overview-patch\ndata: {"profilesPatch":{"set":[{"id":"a","v":4},{"id":"missing","v":5},{"id":"c"}]}}\n\n');
  patch(10, '{"set":{"profiles":[{"id":"a"}]}}');
  patch(11, '{"profilesPatch":{"set":[{"id":"a","v":1}]}}');
  patch(12, '{"del":["profiles"]}');
  patch(13, '{"profilesPatch":{"set":[{"id":"a"}]}}');
  assert.equal(await read(), "raw 13");
  patch(14, '{"set":{"a":1}}');
  patch(15, '{"set":{"b":2}}');
  patch(16, "bad");
  patch(17, '{"set":{"c":3}}');
  patch(18, '{"del":["a"]}');
  assert.equal(await read(), 'id: r.18\nevent: overview-patch\ndata: {"set":{"c":3},"del":["a"]}\n\n');
  patch(19, '{"set":{"d":4}}');
  patch(20, '{"del":["d"]}');
  client.rawOverview("full", true);
  client.raw("after");
  assert.equal(await read(), "full");
  assert.equal(await read(), "after");
  await stream.return!();
});

test("resumed devices use the first remaining stream in join order across batches, including replacements", async () => {
  const { events } = setup(testClock().clock);
  const reads: string[] = [];
  const told: [string, number][] = [];
  const controllers: AbortController[] = [];
  let revision = 1;
  events.follow({ overview: async (v) => {
    reads.push(v.name);
    return { device: v.device, revision };
  } });
  const join = async (device: string, name = device, since: string | null = null) => {
    const c = new AbortController();
    controllers.push(c);
    const answer = await events.open({ ...viewer("a@x"), device, name }, "zh", false, [], [], since, false, [], false, null, { signal: c.signal, noping: true });
    const stream = answer.body as unknown as { relay(send: (text: string) => void, end: () => void): void };
    stream.relay((text) => {
      if (/\nevent: overview(-patch)?\n/.test(text)) told.push([name, Number(text.split("\n")[0]!.split(".")[1])]);
    }, () => {});
    return c;
  };
  const old = await join("a", "old");
  await join("b");
  const gone = await join("gone");
  const replaced = await join("x", "replaced");
  await join("a", "second");
  await join("c");
  await join("a", "third");
  await join("d");
  await join("e");
  const idle = Array.from({ length: 32 }, (_, i) => "idle" + i);
  for (const key of idle) await join(key);
  const cursor = (events as any).log.at();
  // Real resumes mark the keys dirty, then leave before the round begins.
  for (const key of ["x", "e", "d", "gone", "c", "a", "b"]) (await join(key, "temporary", cursor)).abort();
  old.abort();
  gone.abort();
  replaced.abort();
  await join("x", "new");
  await settle();
  const selected = ["b", "second", "c", "d", "e", "new"];
  assert.deepEqual(reads.splice(0), selected);
  assert.deepEqual(told.map(([name]) => name), ["b", "second", "third", "c", "d", "e", "new"]);
  const ids = told.splice(0).map(([, id]) => id);
  assert.equal(ids[1], ids[2]);
  assert.ok(ids.every((id, i) => i === 0 || i === 2 || id > ids[i - 1]!));

  revision++;
  events.overviewChanged();
  await settle();
  assert.deepEqual(reads, [...selected.slice(0, -1), ...idle, "new"]);
  // (those with a baseline told it as a patch first, those without whole after: emitOverviewBatch)
  assert.deepEqual(told.map(([name]) => name), ["b", "second", "third", "c", "d", "e", "new", ...idle]);
  for (const c of controllers) c.abort();
});

test("a chat let go to the cloud archive (quiet) is not told chat-changed, its shared row still read again", async () => {
  // Told chat-changed as it was evicted, devices read it and brought it straight back from the archive.
  const { events, change, reads } = setup(testClock().clock);
  const theirs = reader((await events.open(viewer("a@x"), "zh", false, [], [], null)).body as AsyncIterable<Buffer>);
  await settle();
  assert.deepEqual(reads, ["sharedOf"]);
  change({ type: "thread", id: 4, entries: [], quiet: true });
  await settle();
  assert.deepEqual(reads, ["sharedOf", "sharedOf"], "the shared chat list still hears it");
  assert.deepEqual(theirs.got.filter((e) => e.event === "chat-changed"), [], "evicted: no chat-changed");
  change({ type: "thread", id: 4, entries: [] });
  await settle();
  assert.deepEqual(theirs.got.filter((e) => e.event === "chat-changed").map((e) => e.data), [{ thread: 4 }], "not quiet: told");
  await theirs.close();
});

test("a shared watermark waits through the right read and fails open on a lost baseline", async () => {
  const { events, change, readers, rows } = setup(testClock().clock);
  assert.equal(events.eventHead(), null);
  assert.equal(await events.whenSharedFlushed(), null);
  const stream = await opened(events);
  const read = readers.read;
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const gates = [first, second];
  readers.read = async (op: string, args: unknown) => {
    const text = await read(op, args);
    if (op === "sharedOf") await gates.shift()!.promise;
    return text;
  };
  const write = (title: string) => {
    rows["a@x"] = [{ id: "1", title }];
    change({ type: "thread", id: 1, entries: [] });
    return events.whenSharedFlushed();
  };
  const a = write("A");
  await settle();
  let answered = false;
  const b = write("B").then((at) => { answered = true; return at; });
  first.resolve();
  const at = await given(a, "first diff");
  await settle();
  assert.equal(answered, false);
  assert.equal(at, stream.got.find((f) => f.event === "chat-shared" && f.data.title === "A")?.id);
  second.resolve();
  const next = await given(b, "second diff");
  await settle();
  assert.equal(next, stream.got.find((f) => f.event === "chat-shared" && f.data.title === "B")?.id);
  assert.equal(await given(events.whenSharedFlushed(), "no-op"), next);
  readers.read = async () => { throw new Error("reader failed"); };
  assert.equal(await given(write("C"), "failed diff"), null);
  await stream.close();
});

/// A station's `overview` as a busy one says it, in miniature: readings the size a real station's are, and `n` accounts.
function busyOverview(n: number) {
  const GiB = 1024 ** 3;
  return {
    counts: { sessions: 40, running: 3, warm: 5 },
    profiles: Array.from({ length: n }, (_, i) => ({
      id: `p${i}`,
      name: `account ${i}`,
      runtime: i % 2 === 0 ? "claude" : "agy",
      models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gemini-4-neon"],
      usage: { turns: 10 * i, lastUsed: 1_700_000_000_000 + i },
      quota: { state: "ok", checkedAt: 1_700_000_000_000, windows: [{ label: "5h", usedPercent: i, resetsAt: 1_900_000_000_000 + i * 1_000 }] },
    })),
    machine: { cpu: 12.5, cores: 24, memory: 128 * GiB, freeMemory: 40 * GiB, load: [3.1, 2.9, 2.7], os: "darwin", arch: "arm64", host: "station-0" },
    disk: { freeBytes: 500 * GiB, totalBytes: 2000 * GiB, path: "/" },
    processes: Array.from({ length: 12 }, (_, i) => ({ pgid: 4000 + i, startedAt: 1_700_000_000_000 + i, runtime: "claude", label: `chat ${i} of the station`, rssMb: 300 + i })),
    copies: { to: 3, chats: 120, keepers: [{ id: "k1", to: 3, at: 60_000 }, { id: "k2", to: 3, at: 60_000 }] },
  };
}

test("a counts tick on a busy station is told as its counts alone, the readings moving within their step left out", async () => {
  const { events } = setup(testClock().clock);
  const state = busyOverview(8);
  events.follow({ overview: async () => structuredClone(state) });
  const s = reader((await events.open({ ...viewer("a@x"), device: "dev-c" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    state.counts.running = 4;
    state.machine.cpu = 47.25;
    state.machine.freeMemory -= 1024 ** 3;
    for (const p of state.processes) p.rssMb += 7;
    state.disk.freeBytes -= 1024 ** 2;
    events.overviewChanged();
    await settle();
    const patch = s.got.find((e) => e.event === "overview-patch")!;
    const after = JSON.stringify(patch.data);
    // What the station told before: the same counts and every reading again, raw.
    const before = JSON.stringify({ set: { copies: state.copies, counts: state.counts, disk: state.disk, machine: state.machine, processes: state.processes } });
    assert.equal(after, '{"set":{"counts":{"sessions":40,"running":4,"warm":5}}}');
    assert.equal(Buffer.byteLength(after), 55);
    assert.equal(Buffer.byteLength(before), 1632);
  } finally {
    await s.close();
  }
});

test("a profilePatch stream beside a table stream of its device is told one account that moved, not the whole table", async () => {
  const time = testClock();
  const { events } = setup(time.clock);
  const state = busyOverview(77);
  events.follow({ overview: async () => structuredClone(state) });
  const device = { ...viewer("a@x"), device: "dev-mixed" };
  const rows = reader((await events.open(device, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  // A stream of the same device that says no `profilePatch=1` (told `set.profiles`).
  const table = reader((await events.open(device, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  const applied = (got: readonly { event?: string; data?: any }[]) => {
    let cur: any = null;
    for (const f of got) {
      if (f.event === "overview") cur = structuredClone(f.data);
      else if (f.event === "overview-patch" && cur) {
        if (f.data.set) Object.assign(cur, f.data.set);
        if (f.data.del) for (const k of f.data.del) delete cur[k];
        if (f.data.profilesPatch?.set) {
          const byId = new Map(f.data.profilesPatch.set.map((p: any) => [p.id, p]));
          cur.profiles = cur.profiles.map((p: any) => byId.get(p.id) ?? p);
        }
      }
    }
    return cur;
  };
  try {
    events.overviewChanged();
    await settle();
    state.profiles[5]!.usage.lastUsed += 60_000;
    state.profiles[5]!.usage.turns += 1;
    events.overviewChanged();
    await settle();
    const patch = rows.got.filter((e) => e.event === "overview-patch")[0]!;
    assert.equal(patch.data.set, undefined);
    assert.deepEqual(patch.data.profilesPatch.set.map((p: any) => p.id), ["p5"]);
    const after = Buffer.byteLength(JSON.stringify(patch.data));
    const before = Buffer.byteLength(JSON.stringify({ set: { profiles: state.profiles } }));
    assert.equal(after, 321);
    assert.equal(before, 23_044);

    // Reset stamps far from now drift on one account alone while counts move: the table stream takes them, the rows
    // stream the one row, so both end on the station's bytes and a later bounce back reaches both.
    state.counts.running = 9;
    state.profiles[7]!.quota.windows[0]!.resetsAt += 5_000;
    events.overviewChanged();
    await settle();
    const drift = rows.got.filter((e) => e.event === "overview-patch")[1]!;
    assert.deepEqual(drift.data.profilesPatch.set.map((p: any) => p.id), ["p7"]);
    state.profiles[7]!.quota.windows[0]!.resetsAt -= 5_000;
    state.counts.running = 10;
    events.overviewChanged();
    await settle();
    assert.deepEqual(applied(rows.got), state);
    assert.deepEqual(applied(table.got), state);
  } finally {
    await rows.close();
    await table.close();
  }
});

/// What a stream holds after the frames it was told, as a core applies them.
function appliedOverview(got: readonly { event?: string; data?: any }[]) {
  let cur: any = null;
  for (const f of got) {
    if (f.event === "overview") cur = structuredClone(f.data);
    else if (f.event === "overview-patch" && cur) {
      if (f.data.set) Object.assign(cur, f.data.set);
      if (f.data.del) for (const k of f.data.del) delete cur[k];
      if (f.data.profilesPatch?.set) {
        const byId = new Map(f.data.profilesPatch.set.map((p: any) => [p.id, p]));
        cur.profiles = cur.profiles.map((p: any) => byId.get(p.id) ?? p);
      }
    }
  }
  return cur;
}

for (const bounce of [true, false]) {
  test(`a stream coming back is told whole while its sibling takes the row that drifted, so ${bounce ? "a bounce back" : "a stamp kept"} near the reset reaches both`, async () => {
    const time = testClock();
    const T = 1_800_000_600_000;
    await time.adjust(T - 600_000);
    const { events, change } = setup(time.clock);
    const state: any = {
      counts: { running: 0 },
      profiles: [
        { id: "p1", runtime: "claude", quota: { state: "ok", checkedAt: T - 600_000, windows: [{ label: "5h", usedPercent: 50, resetsAt: T }] } },
        { id: "p2", runtime: "claude", quota: { state: "ok", checkedAt: T - 600_000, windows: [{ label: "5h", usedPercent: 5, resetsAt: T + 7_200_000 }] } },
      ],
    };
    events.follow({ overview: async () => structuredClone(state) });
    const device = { ...viewer("a@x"), device: "dev-back" };
    const open = async (since: string | null) =>
      reader((await events.open(device, "zh", false, [], [], since, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
    const stay = await open(null);
    let away = await open(null);
    try {
      events.overviewChanged();
      await settle();
      change({ type: "session", key: "s1" });
      await settle();
      const heard = away.got.findLast((e) => e.id)!.id!;
      await away.close();
      // While it is away: a patch it misses.
      state.counts.running = 1;
      events.overviewChanged();
      await settle();
      // It comes back as the reset drifts within its minute, far from now (nothing moves as compared).
      state.profiles[0].quota.windows[0].resetsAt = T + 20_000;
      away = await open(heard);
      await settle();
      assert.equal(away.got.filter((e) => e.event === "overview").length, 1, "told whole as it came back");
      const row = stay.got.filter((e) => e.event === "overview-patch").at(-1)!;
      assert.deepEqual(row.data.profilesPatch?.set.map((p: any) => p.id), ["p1"], "the sibling takes the drifted row");
      assert.deepEqual(appliedOverview(stay.got), state);
      assert.deepEqual(appliedOverview(away.got), state);
      // Near the reset: the provider bounces it back, or keeps it.
      await time.adjust(590_000);
      if (bounce) state.profiles[0].quota.windows[0].resetsAt = T;
      state.counts.running = 2;
      events.overviewChanged();
      await settle();
      assert.deepEqual(appliedOverview(stay.got), state);
      assert.deepEqual(appliedOverview(away.got), state);
      await time.adjust(60_000);
      events.overviewChanged();
      await settle();
      assert.deepEqual(appliedOverview(stay.got), state);
      assert.deepEqual(appliedOverview(away.got), state);
    } finally {
      await stay.close();
      await away.close();
    }
  });
}

test("row and table patch streams of one device both take a row whose bytes alone moved", async () => {
  const { events } = setup(testClock().clock);
  const state: any = {
    counts: { running: 0 },
    profiles: [
      { id: "p1", runtime: "claude", usage: { turns: 1 }, quota: { state: "ok", checkedAt: 1_000, windows: [] } },
      { id: "p2", runtime: "claude", usage: { turns: 1 }, quota: { state: "ok", checkedAt: 1_000, windows: [] } },
      { id: "p3", runtime: "claude", usage: { turns: 1 }, quota: { state: "ok", checkedAt: 1_000, windows: [] } },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const device = { ...viewer("a@x"), device: "dev-two" };
  const rows = reader((await events.open(device, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  const other = reader((await events.open(device, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    // Counts move while p2's `checkedAt` moves alone (compared as nothing).
    state.counts.running = 1;
    state.profiles[1].quota.checkedAt = 2_000;
    events.overviewChanged();
    await settle();
    assert.deepEqual(rows.got.filter((e) => e.event === "overview-patch").at(-1)!.data.profilesPatch.set.map((p: any) => p.id), ["p2"]);
    assert.deepEqual(appliedOverview(rows.got), state);
    assert.deepEqual(appliedOverview(other.got), state);
    // An account's use moves beside another's `checkedAt`: both rows.
    state.profiles[0].usage.turns = 2;
    state.profiles[2].quota.checkedAt = 3_000;
    events.overviewChanged();
    await settle();
    assert.deepEqual(rows.got.filter((e) => e.event === "overview-patch").at(-1)!.data.profilesPatch.set.map((p: any) => p.id), ["p1", "p3"]);
    assert.deepEqual(appliedOverview(rows.got), state);
    assert.deepEqual(appliedOverview(other.got), state);
  } finally {
    await rows.close();
    await other.close();
  }
});

test("machine coming or going alone is told as a patch, never lost", async () => {
  const { events } = setup(testClock().clock);
  const state: any = { counts: { running: 0 } };
  events.follow({ overview: async () => structuredClone(state) });
  const s = reader((await events.open({ ...viewer("a@x"), device: "dev-m" }, "zh", false, [], [], null, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  try {
    events.overviewChanged();
    await settle();
    state.machine = { cores: 8 };
    events.overviewChanged();
    await settle();
    assert.deepEqual(s.got.filter((e) => e.event === "overview-patch").at(-1)!.data, { set: { machine: { cores: 8 } } });
    delete state.machine;
    events.overviewChanged();
    await settle();
    assert.deepEqual(s.got.filter((e) => e.event === "overview-patch").at(-1)!.data, { del: ["machine"] });
    assert.deepEqual(appliedOverview(s.got), state);
  } finally {
    await s.close();
  }
});

test("a whole stream beside a stream coming back takes the drifted rows too, so a stamp kept near the reset reaches it", async () => {
  const time = testClock();
  const T = 1_800_000_600_000;
  await time.adjust(T - 600_000);
  const { events, change } = setup(time.clock);
  const state: any = {
    note: 0,
    profiles: [
      { id: "p1", runtime: "claude", quota: { state: "ok", checkedAt: T - 600_000, windows: [{ label: "5h", usedPercent: 50, resetsAt: T }] } },
      { id: "p2", runtime: "claude", quota: { state: "ok", checkedAt: T - 600_000, windows: [{ label: "5h", usedPercent: 5, resetsAt: T + 7_200_000 }] } },
    ],
  };
  events.follow({ overview: async () => structuredClone(state) });
  const device = { ...viewer("a@x"), device: "dev-whole" };
  const whole = reader((await events.open(device, "zh", false, [], [], null, false, [], false, null)).body as AsyncIterable<Buffer>);
  const open = async (since: string | null) =>
    reader((await events.open(device, "zh", false, [], [], since, false, [], false, null, { profilePatch: true })).body as AsyncIterable<Buffer>);
  let away = await open(null);
  try {
    events.overviewChanged();
    await settle();
    change({ type: "session", key: "s1" });
    await settle();
    const heard = away.got.findLast((e) => e.id)!.id!;
    await away.close();
    // While it is away: a frame it misses (not counts).
    state.note = 1;
    events.overviewChanged();
    await settle();
    // It comes back as the reset drifts within its minute, far from now.
    state.profiles[0].quota.windows[0].resetsAt = T + 20_000;
    away = await open(heard);
    await settle();
    assert.deepEqual(appliedOverview(whole.got), state);
    assert.deepEqual(appliedOverview(away.got), state);
    // Into the reset's minute with nothing changed: both still hold the station's.
    await time.adjust(590_000);
    events.overviewChanged();
    await settle();
    assert.deepEqual(appliedOverview(whole.got), state);
    assert.deepEqual(appliedOverview(away.got), state);
  } finally {
    await whole.close();
    await away.close();
  }
});

test("overview resume opt-in merges missed changes above replay without advancing the device", async () => {
  const { events, change } = setup(testClock().clock);
  const state = { counts: { running: 0 }, stable: "x".repeat(500), profiles: [{ id: "p1", value: 0 }, { id: "p2" }] };
  events.follow({ overview: async () => structuredClone(state) });
  const v = { ...viewer("lin@example.com"), device: "resume" };
  const open = async (since: string | null) => reader((await events.open(v, "zh", false, [], [], since, false, [], false, null,
    { profilePatch: true, overviewResumePatch: true })).body as AsyncIterable<Buffer>);
  const sibling = await open(null);
  events.overviewChanged();
  await settle();
  const heard = sibling.got.findLast(e => e.id)!.id!;
  state.profiles[0]!.value = 1;
  events.overviewChanged();
  await settle();
  state.counts.running++;
  events.overviewChanged();
  await settle();
  change({ type: "thread", id: 9, entries: [{ n: 1 } as any] });
  await settle();
  const back = await open(heard);
  await settle();
  const frames = back.got.filter(e => e.event === "overview" || e.event === "overview-patch");
  assert.deepEqual(frames.map(e => e.event), ["overview-patch"]);
  assert.deepEqual(frames[0]!.data.set.counts, state.counts);
  assert.deepEqual(frames[0]!.data.profilesPatch.set, [state.profiles[0]]);
  assert.ok(Number(frames[0]!.id!.split(".")[1]) > Number(back.got.find(e => e.event === "thread")!.id!.split(".")[1]));
  await back.close();
  await sibling.close();
});

test("overview resume opt-in validates projected tags, preserves siblings and expires history", async () => {
  const { runtimeCompatible } = await import("../src/api/runtime-compat.ts");
  const time = testClock();
  const { events } = setup(time.clock);
  const v = viewer("lin@example.com");
  const state = {
    counts: { running: 0 },
    disk: { freeBytes: 500 * 2 ** 30, totalBytes: 1000 * 2 ** 30 },
    processes: [{ pid: 7, rssMb: 100 }],
    profiles: [{ id: "p", runtime: "claude", check: { checkedAt: 10 } }, { id: "q", runtime: "hermes" }],
  };
  const drift = () => {
    state.disk.freeBytes -= 2 ** 30;
    state.processes[0]!.rssMb++;
    state.profiles[0]!.check!.checkedAt++;
  };
  events.follow({ overview: async () => structuredClone(state) });
  const headers = { "stillfail-runtimes": "codex,claude", "stillfail-profile-services": "1" };
  const tag = () => {
    const projected = runtimeCompatible({ method: "GET", path: "/overview", viewer: v, lang: "zh", query: [], headers, body: Buffer.alloc(0) },
      { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(state)) });
    assert.ok(Buffer.isBuffer(projected.body));
    return overviewProjectedTag(v, headers, projected.body);
  };
  const open = async (since: string | null, overviewTag = tag()) => reader((await events.open(v, "zh", false, [], [], since, false, [], false, null,
    { overviewResumePatch: true, overviewTag, headers })).body as AsyncIterable<Buffer>);
  const initial = tag();
  drift();
  const first = await open("old.1", initial);
  await settle();
  const heard = events.eventHead()!;
  const change = async () => {
    state.counts.running++;
    events.overviewChanged();
    await settle();
  };
  await change();
  assert.equal(first.got.findLast(e => e.id)?.event, "overview-patch");
  const second = await open(null);
  const current = tag();
  drift();
  const back = await open(heard, current);
  await settle();
  assert.ok(!back.got.some(e => e.event?.startsWith("overview")));
  const older = await open(heard, "old");
  await settle();
  assert.equal(older.got.findLast(e => e.id)?.event, "overview-patch");
  await change();
  assert.equal(second.got.findLast(e => e.id)?.event, "overview-patch");
  state.counts.running++;
  const different = await open(null);
  await change();
  assert.equal(different.got.findLast(e => e.id)?.event, "overview");
  const wrong = await open(null, "wrong");
  await change();
  assert.equal(wrong.got.findLast(e => e.id)?.event, "overview");
  for (const stream of [first, second, back, older, different, wrong]) await stream.close();
  const healthy = tag();
  state.disk.freeBytes = 9 * 2 ** 30;
  const low = await open(null, healthy);
  await change();
  assert.equal(low.got.findLast(e => e.id)?.event, "overview");
  await low.close();
  assert.equal(events["overviewPatchLog"].size, 1);
  await time.adjust(KEPT_MS + 1000);
  assert.equal(events["overviewPatchLog"].size, 0);
});

test("overview resume opt-in tells siblings only the current change and falls back across gaps", async () => {
  for (const reason of ["changed", "table", "eviction", "oversize", "invalid"]) {
    const { events } = setup(testClock().clock);
    const state = { counts: { running: 0 }, stable: "x".repeat(500), profiles: [{ id: "a", v: 1 }, { id: "b", v: 1 }] };
    events.follow({ overview: async () => structuredClone(state) });
    const v = viewer("lin@example.com");
    const open = async (since: string | null, profilePatch = true) => reader((await events.open(v, "zh", false, [], [], since, false, [], false, null,
      { profilePatch, overviewResumePatch: true })).body as AsyncIterable<Buffer>);
    const sibling = await open(null);
    const publish = async () => { events.overviewChanged(); await settle(); };
    await publish();
    const heard = sibling.got.findLast(e => e.id)!.id!;
    state.profiles[0]!.v++;
    await publish();
    const ring = [...events["overviewPatchLog"].values()][0]!;
    if (reason === "eviction") {
      for (let i = 0; i < 32; i++) { state.counts.running++; await publish(); }
      assert.equal(ring.entries.length, 32);
    } else if (reason === "oversize") {
      state.stable = "雪".repeat(22000);
      await publish();
      assert.equal([...events["overviewPatchLog"].values()][0]!.entries.length, 0);
    } else if (reason === "invalid") {
      state.counts.running++;
      await publish();
      ring.entries[0]!.patchJson = JSON.stringify({ del: ["profiles"] });
      ring.entries[1]!.patchJson = JSON.stringify({ profilesPatch: { set: state.profiles } });
    } else if (reason === "changed") state.counts.running++;
    const back = await open(heard, reason !== "table");
    await settle();
    const caught = back.got.filter(e => e.event === "overview" || e.event === "overview-patch");
    assert.deepEqual(caught.map(e => e.event), [reason === "changed" ? "overview-patch" : "overview"], reason);
    if (reason === "changed") {
      assert.deepEqual(caught[0]!.data.profilesPatch.set, [state.profiles[0]]);
      assert.deepEqual(caught[0]!.data.set.counts, state.counts);
      const latest = sibling.got.findLast(e => e.event === "overview-patch")!;
      assert.deepEqual(latest.data.set.counts, state.counts);
      assert.equal(latest.data.profilesPatch, undefined);
      assert.equal(ring.entries.length, 2);
      assert.equal(ring.entries[1]!.usesProfilesPatch, false);
    }
    await back.close();
    await sibling.close();
  }
});

test("shared slim separates live relay recipients and replay without changing the event log", async () => {
  const { events, rows, change } = setup(testClock().clock);
  const controller = new AbortController();
  const sinks: string[][] = [];
  const send = (ids: number[], text: string) => { for (const id of ids) sinks[id]!.push(text); };
  const relay = async (slim: boolean, since: string | null) => {
    const frames: string[] = [];
    const hub = { id: sinks.push(frames) - 1, send };
    const headers: Record<string, string> = slim ? { "Stillfail-Shared-Slim": "1" } : {};
    const answer = await events.open(viewer("lin@example.com"), "en", false, [], [], since, false, [], false, null, { hub, headers, signal: controller.signal });
    (answer.body as unknown as { relay(send: (s: string) => void, ended: () => void): void }).relay((text) => frames.push(text), () => {});
    return frames;
  };
  try {
    const full = await relay(false, null);
    const compact = await relay(true, null);
    change({ type: "session", key: "1" });
    await settle();
    const at = events.eventHead()!;
    const row = { id: "2", ws: "w", opened: [{ led: true, active: true, asks: true }], answered: [], answeredBy: "lin@example.com" };
    rows["a@x"]!.push(row);
    change({ type: "session", key: "2" });
    await settle();
    const replay = await relay(true, at);
    const legacy = await relay(false, at);
    await settle();
    const data = (xs: string[]) => xs.join("").split("event: chat-shared\ndata: ").at(-1)!.split("\n")[0];
    assert.equal(data(full), JSON.stringify(row));
    assert.equal(data(legacy), data(full));
    const projected = JSON.parse(data(compact)!);
    assert.deepEqual(projected.openedCounts, [1, 1, 1]);
    assert.ok(projected.openedDigest && !projected.opened && !projected.answered && !projected.answeredBy);
    assert.equal(data(replay), data(compact));
  } finally {
    controller.abort();
  }
});
