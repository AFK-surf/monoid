// What an export pass says it spent its time on (`"diag"`, beside its answer: builders_replica `pass_diag.pion`): kept
// clean and beside the pass by the runner (runner.ts `cleanPassDiag`, `passDiagOf`), never in it, and said by the copies
// on the `replica.export` span and, for a pass of a second or more, in one log line, naming no path, station or chat.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { Effect, Exit, Scope, type Clock } from "effect";
import { TestClock } from "effect/testing";
import type { Traces } from "../src/mesh/traces.ts";
import { type Line, hearLines } from "../src/ops/log.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Copies, SLOW_PASS_MS, diagAttributes, slowPassMs, telemetryCount } from "../src/replica/copies.ts";
import { ProgramRunner, type ReplicaPassDiag, type Runner, type WorkPassed, cleanPassDiag, passDiagOf } from "../src/replica/runner.ts";
import { InlineRunner } from "./reference/replica-work.ts";
import { HOME, station } from "./replica-fakes.ts";

type Json = any;
const scopes: Scope.Closeable[] = [];
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  hearLines(null);
  for (const c of closing.splice(0).reverse()) await c().catch(() => {});
  for (const s of scopes.splice(0)) await Effect.runPromise(Scope.close(s, Exit.void));
});

function testClock(): Clock.Clock & { move: (ms: number) => Promise<void> } {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return Object.assign(clock, { move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)) });
}

const DIAG: ReplicaPassDiag = {
  trMode: "sessions",
  dbMs: 120,
  trDiscoverMs: 900,
  trSqlMs: 40,
  trPackMs: 300,
  writeMs: 60,
  foldMs: 30,
  gcMs: 5,
  trTrunc: true,
  trResume: false,
  trSealedHits: 7,
  trSealedCount: 12,
  trPackFailed: 1,
  trFilesPacked: 3,
  trBytesRead: 12_582_912,
  trChunksCached: 2,
  trChunksWritten: 1,
  trLooks: 44,
  trRowsAsked: 9,
};

/// The program's process as the runner hears it: each ask answered as `answer` says, a pass's with `diag` beside it
/// (none where undefined), after `during` (a pass taking time on the test's clock).
function fakeThread(answer: (m: Json) => Promise<unknown>, diag: unknown, during: () => Promise<void> = async () => {}) {
  let heard: (m: Json) => void = () => {};
  return {
    on(event: string, f: (m: Json) => void) {
      if (event === "message") heard = f;
      return this;
    },
    postMessage(m: Json) {
      void (async () => {
        try {
          const a = await answer(m);
          if (m.type === "pass") await during();
          // (as it crosses the pipe: JSON)
          const said: Json = { id: m.id, answer: JSON.parse(JSON.stringify(a ?? null)), cpuMs: 1.5 };
          if (m.type === "pass" && diag !== undefined) said.diag = diag;
          heard(said);
        } catch (e) {
          heard({ id: m.id, error: (e as Error).message });
        }
      })();
    },
    kill() {},
  };
}

const PASSED = { heads: {}, more: false, wrote: 0, read: 0, empty: true };

test("cleanPassDiag keeps the three modes, whole numbers not below 0 and booleans, and nothing else", () => {
  assert.equal(cleanPassDiag(undefined), undefined);
  assert.equal(cleanPassDiag(null), undefined);
  assert.equal(cleanPassDiag("sweep"), undefined);
  assert.equal(cleanPassDiag([1, 2]), undefined);
  assert.deepEqual(cleanPassDiag(DIAG), DIAG);
  const dirty = cleanPassDiag({ ...DIAG, trMode: "/home/someone/.claude/projects", dbMs: -4, trSqlMs: 2.7, trPackMs: "300", writeMs: Number.NaN, gcMs: Infinity, trTrunc: "yes", trResume: 1, path: "/secret", session: "s-1" })!;
  assert.equal(dirty.trMode, "none");
  assert.equal(dirty.dbMs, 0);
  assert.equal(dirty.trSqlMs, 2);
  assert.equal(dirty.trPackMs, 0);
  assert.equal(dirty.writeMs, 0);
  assert.equal(dirty.gcMs, 0);
  assert.equal(dirty.trTrunc, false);
  assert.equal(dirty.trResume, false);
  assert.deepEqual(Object.keys(dirty).sort(), Object.keys(DIAG).sort(), "only the diag's own keys");
  assert.equal(cleanPassDiag({})!.trMode, "none");
  assert.equal(cleanPassDiag({ trMode: "sweep" })!.trMode, "sweep");
  // (past a safe integer: an OTLP int64 would overflow)
  const huge = cleanPassDiag({ ...DIAG, dbMs: 1e100, trBytesRead: Number.MAX_SAFE_INTEGER + 2, trLooks: Number.MAX_SAFE_INTEGER })!;
  assert.equal(huge.dbMs, 0);
  assert.equal(huge.trBytesRead, 0);
  assert.equal(huge.trLooks, Number.MAX_SAFE_INTEGER);
});

test("telemetryCount and slowPassMs say only safe whole numbers: a slow pass from SLOW_PASS_MS on, none of a clock saying no time", () => {
  for (const bad of ["/private/example", -1, Number.NaN, Infinity, 1.5, 2 ** 60, null, undefined]) assert.equal(telemetryCount(bad), 0, String(bad));
  assert.equal(telemetryCount(0), 0);
  assert.equal(telemetryCount(3), 3);
  assert.equal(slowPassMs(SLOW_PASS_MS), SLOW_PASS_MS);
  assert.equal(slowPassMs(SLOW_PASS_MS + 0.9), SLOW_PASS_MS);
  assert.equal(slowPassMs(SLOW_PASS_MS - 0.1), null);
  assert.equal(slowPassMs(-5), null);
  assert.equal(slowPassMs(Number.NaN), null);
  assert.equal(slowPassMs(Infinity), null);
  assert.equal(slowPassMs(-Infinity), null);
  assert.equal(slowPassMs(Number.MAX_SAFE_INTEGER * 4), null);
});

test("a pass's diag is kept beside it: its keys and JSON as they were, none where none was said", async () => {
  const runner = new ProgramRunner({ db: "x", replica: "x", dataDir: "x", origin: "o" }, () => fakeThread(async (m) => (m.type === "pass" ? PASSED : null), { ...DIAG, path: "/secret" }) as Json);
  closing.push(() => runner.close(0));
  const passed = await runner.pass({} as Json);
  assert.deepEqual(Object.keys(passed), Object.keys(PASSED));
  assert.equal(JSON.stringify(passed), JSON.stringify(PASSED));
  assert.deepEqual(passDiagOf(passed), DIAG);

  const plain = new ProgramRunner({ db: "x", replica: "x", dataDir: "x", origin: "o" }, () => fakeThread(async (m) => (m.type === "pass" ? PASSED : null), undefined) as Json);
  closing.push(() => plain.close(0));
  const none = await plain.pass({} as Json);
  assert.equal(passDiagOf(none), undefined);
  assert.equal(passDiagOf({ ...PASSED } as WorkPassed), undefined, "a pass no runner answered has none");
});

test("diagAttributes names every number, flag and the mode as stillfail.replica.*, none without a diag", () => {
  assert.deepEqual(diagAttributes(undefined), []);
  const attrs = new Map(diagAttributes(DIAG));
  assert.equal(attrs.size, 19);
  assert.equal(attrs.get("stillfail.replica.tr_mode"), "sessions");
  assert.equal(attrs.get("stillfail.replica.db_ms"), 120);
  assert.equal(attrs.get("stillfail.replica.tr_discover_ms"), 900);
  assert.equal(attrs.get("stillfail.replica.tr_sql_ms"), 40);
  assert.equal(attrs.get("stillfail.replica.tr_pack_ms"), 300);
  assert.equal(attrs.get("stillfail.replica.write_ms"), 60);
  assert.equal(attrs.get("stillfail.replica.fold_ms"), 30);
  assert.equal(attrs.get("stillfail.replica.gc_ms"), 5);
  assert.equal(attrs.get("stillfail.replica.tr_trunc"), true);
  assert.equal(attrs.get("stillfail.replica.tr_resume"), false);
  assert.equal(attrs.get("stillfail.replica.tr_sealed_hits"), 7);
  assert.equal(attrs.get("stillfail.replica.tr_sealed_count"), 12);
  assert.equal(attrs.get("stillfail.replica.tr_pack_failed"), 1);
  assert.equal(attrs.get("stillfail.replica.tr_files_packed"), 3);
  assert.equal(attrs.get("stillfail.replica.tr_bytes_read"), 12_582_912);
  assert.equal(attrs.get("stillfail.replica.tr_chunks_cached"), 2);
  assert.equal(attrs.get("stillfail.replica.tr_chunks_written"), 1);
  assert.equal(attrs.get("stillfail.replica.tr_looks"), 44);
  assert.equal(attrs.get("stillfail.replica.tr_rows_asked"), 9);
  for (const v of attrs.values()) assert.ok(["string", "number", "boolean"].includes(typeof v));
});

/// A station of its own (no keepers) whose export runs through a `ProgramRunner` answering as the inline export does,
/// each pass taking `passMs` on the test's clock, its diag `DIAG` (its `wrote` as `wrote` says, where given); the
/// passes the copies were given, the `replica.export` spans and log lines heard.
async function exportOnce(passMs: number, wrote?: unknown) {
  const clock = testClock();
  const made = station();
  closing.push(async () => rmSync(made.data, { recursive: true, force: true }));
  const A = "a".repeat(64);
  const inline = new InlineRunner({ db: join(made.data, "stillfail.db"), replica: join(made.data, "replica"), dataDir: made.data, origin: A, now: () => clock.currentTimeMillisUnsafe() });
  const runner = new ProgramRunner({ db: "x", replica: "x", dataDir: made.data, origin: A }, () =>
    fakeThread(
      async (m) => {
        if (m.type === "places") return inline.places(m.places);
        if (m.type === "pass") {
          const p = await inline.pass(m.told);
          return wrote === undefined ? p : { ...p, wrote };
        }
        if (m.type === "newGenerations") return inline.newGenerations(m.after);
        if (m.type === "sources") return inline.sources(m.hashes);
        return null;
      },
      DIAG,
      () => clock.move(passMs),
    ) as Json);
  const passes: WorkPassed[] = [];
  const watched: Runner = {
    places: (p) => runner.places(p),
    pass: async (t) => {
      const p = await runner.pass(t);
      passes.push(p);
      return p;
    },
    newGenerations: (a) => runner.newGenerations(a),
    sources: (h) => runner.sources(h),
    close: (g) => runner.close(g),
  };
  const spans: { name: string; attributes: [string, unknown][]; failed: boolean }[] = [];
  const traces = {
    startRoot: () => ({ id: "span", parent: { trace: "trace", span: "" }, started: 0n, wallNs: 0n }),
    endInternal: (_span: unknown, name: string, attributes: [string, unknown][], failed: boolean) => spans.push({ name, attributes, failed }),
  } as unknown as Traces;
  const fibers = new Fibers("copies", clock);
  const copies = new Copies({
    data: made.data,
    here: () => A,
    places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }] }),
    roster: () => [{ id: A, name: "a" }],
    ask: async () => {
      throw new Error("no other station");
    },
    runner: watched,
    fibers,
    changed: () => {},
    restart: async () => null,
    traces: () => traces,
  });
  closing.push(async () => {
    await copies.close();
    await runner.close(0);
    await inline.close();
    await fibers.close();
    try {
      made.store.close();
    } catch {}
  });
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  await copies.start();
  await copies.settle();
  hearLines(null);
  return { made, A, passes, spans: spans.filter((s) => s.name === "replica.export"), slow: lines.filter((l) => l.message === "slow export pass") };
}

test("replica.export carries the pass's diag; a pass of a second or more says it in one line naming no path or id", async () => {
  const { made, A, spans, slow } = await exportOnce(SLOW_PASS_MS + 500);
  assert.ok(spans.length > 0, "a pass ended its span");
  for (const s of spans) {
    const attrs = new Map(s.attributes);
    assert.equal(s.failed, false);
    for (const [k, v] of diagAttributes(DIAG)) assert.equal(attrs.get(k), v, k);
  }
  assert.equal(slow.length, spans.length, "each slow pass said once");
  const line = slow[0]!;
  assert.equal(line.level, "INFO");
  assert.equal(line.fields.wallMs, SLOW_PASS_MS + 500);
  assert.equal(typeof line.fields.reason, "string");
  assert.equal(typeof line.fields.changed, "number");
  for (const [k, v] of Object.entries(DIAG)) assert.equal(line.fields[k], v, k);
  assert.deepEqual(Object.keys(line.fields).sort(), ["changed", "reason", "wallMs", ...Object.keys(DIAG)].sort());
  for (const v of Object.values(line.fields)) assert.ok(["string", "number", "boolean"].includes(typeof v));
  const said = JSON.stringify(line.fields) + JSON.stringify(spans);
  for (const secret of [made.data, A, HOME, ...made.sessions]) assert.ok(!said.includes(secret), `no path or id: ${secret}`);
});

test("a pass under a second says nothing in the log, its span the diag all the same", async () => {
  const { spans, slow } = await exportOnce(SLOW_PASS_MS - 1);
  assert.ok(spans.length > 0);
  assert.equal(new Map(spans[0]!.attributes).get("stillfail.replica.tr_mode"), "sessions");
  assert.deepEqual(slow, []);
});

test("a pass of exactly SLOW_PASS_MS is said slow", async () => {
  const { slow } = await exportOnce(SLOW_PASS_MS);
  assert.ok(slow.length > 0);
  assert.equal(slow[0]!.fields.wallMs, SLOW_PASS_MS);
});

test("a pass's wrote not a safe count is said 0 on the span and in the log, the pass keeping its own", async () => {
  for (const wrote of ["/private/example", -1, Number.NaN]) {
    const { passes, spans, slow } = await exportOnce(SLOW_PASS_MS + 1, wrote);
    assert.ok(spans.length > 0 && slow.length > 0, String(wrote));
    for (const s of spans) assert.equal(new Map(s.attributes).get("stillfail.changed"), 0, String(wrote));
    for (const l of slow) assert.equal(l.fields.changed, 0, String(wrote));
    const said = JSON.stringify(spans) + JSON.stringify(slow.map((l) => l.fields));
    assert.ok(!said.includes("/private/example"), "no path said");
    // (JSON says NaN as null: what crossed the pipe is what the pass keeps)
    const crossed = JSON.parse(JSON.stringify({ wrote })).wrote;
    for (const p of passes) assert.deepEqual(p.wrote, crossed, "the pass keeps its own wrote");
  }
});
