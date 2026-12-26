import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Traces, otlpBody, parseParent, recordTracePayload } from "../src/mesh/traces.ts";

async function withClock(f: (o: { clock: TestClock.TestClock; flush: (ms?: number) => Promise<void> }) => Promise<void>) {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const flush = async (ms = 3_000) => {
    await Effect.runPromise(clock.adjust(ms));
    for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
  };
  try {
    await f({ clock, flush });
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}

const VALID_PARENT = parseParent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")!;

test("sink aborting traces and throwing synchronously during sent() emits no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await withClock(async ({ clock, flush }) => {
      const traces = new Traces(true, { clock });
      let closePromise: Promise<void> | null = null;
      traces.exportTo(() => {
        closePromise = traces.close();
        throw new Error("sync sink boom");
      });
      const span = traces.start(VALID_PARENT)!;
      traces.end(span, "GET /ping", [], false);
      await flush();
      assert.ok(closePromise !== null);
      await closePromise;
      for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("parseParent rejects non-hex version bytes and uppercase FF, matching Pion traces.pion:164", () => {
  for (const bad of [
    "ZZ-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    "0g-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    "FF-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    "Ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  ]) {
    assert.equal(parseParent(bad), null, `must reject invalid version: ${bad}`);
  }
  const ok = parseParent("0A-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
  assert.ok(ok !== null && ok.sampled);
});

test("close() clears buffered spans and drops post-close span starts and recordings", async () => {
  await withClock(async ({ clock }) => {
    const traces = new Traces(true, { clock });
    const preSpan = traces.start(VALID_PARENT)!;
    const preRoot = traces.startRoot()!;
    traces.end(preSpan, "GET /before", [], false);
    assert.equal(traces.spans.length, 1);

    await traces.close();
    assert.equal(traces.spans.length, 0, "close() must release buffered spans");

    assert.equal(traces.start(VALID_PARENT), null, "start() must return null after close()");
    assert.equal(traces.startRoot(), null, "startRoot() must return null after close()");
    traces.end(preRoot, "GET /after", [], true);
    traces.recordInternal(1_000n, 2_000n, "post.close", [], true, { alwaysKeep: true });
    recordTracePayload(traces, { name: "post.payload", startMs: 10, endMs: 20, failed: true, alwaysKeep: true });
    assert.equal(traces.spans.length, 0, "closed Traces must not buffer new spans");
    await traces.close();
  });
});

test("attribute serialization handles BigInt, non-finite numbers, and circular objects without throwing or emitting doubleValue null", async () => {
  await withClock(async ({ clock }) => {
    const traces = new Traces(true, { clock });
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;

    const span = traces.start(VALID_PARENT)!;
    assert.doesNotThrow(() =>
      traces.end(
        span,
        "GET /attrs",
        [
          ["big", 42n],
          ["nan", Number.NaN],
          ["inf", Number.POSITIVE_INFINITY],
          ["circ", circular],
        ],
        false,
      ),
    );
    const body = JSON.parse(otlpBody("st1", traces.spans));
    const attrs = body.resourceSpans[0].scopeSpans[0].spans[0].attributes as { key: string; value: Record<string, unknown> }[];
    assert.deepEqual(attrs, [
      { key: "big", value: { intValue: "42" } },
      { key: "nan", value: { stringValue: "NaN" } },
      { key: "inf", value: { stringValue: "Infinity" } },
      { key: "circ", value: { stringValue: "[object Object]" } },
    ]);
    await traces.close();
  });
});

test("fractional or non-finite slowMs never throws RangeError during tail-sampling", async () => {
  const hrtime = mock.method(process.hrtime, "bigint", () => 1_000n);
  try {
    await withClock(async ({ clock }) => {
      const traces = new Traces(true, { clock, tailOnly: true, slowMs: 100.5 });
      const span = traces.start(VALID_PARENT)!;
      assert.doesNotThrow(() => traces.end(span, "GET /fast", [], false));
      assert.doesNotThrow(() => traces.recordInternal(0n, 20_000_000n, "op.frac", [], false, { slowMs: 12.5 }));
      assert.doesNotThrow(() => traces.recordInternal(0n, 20_000_000n, "op.inf", [], false, { slowMs: Number.POSITIVE_INFINITY }));
      assert.equal(traces.spans.length, 1);
      assert.equal((traces.spans[0] as any).name, "op.frac");
      await traces.close();
    });
  } finally {
    hrtime.mock.restore();
  }
});

test("end() and endInternal() clamp backward monotonic clock deltas to 0ns, matching Pion traces.pion:411", async () => {
  let now = 50_000_000n;
  const hrtime = mock.method(process.hrtime, "bigint", () => now);
  try {
    await withClock(async ({ clock }) => {
      const traces = new Traces(true, { clock });
      const s1 = traces.start(VALID_PARENT)!;
      const s2 = traces.startRoot()!;
      now = 10_000_000n;
      traces.end(s1, "GET /back", [], false);
      traces.endInternal(s2, "internal.back", [], false);
      assert.equal(traces.spans.length, 2);
      const [r1, r2] = traces.spans as any[];
      assert.equal(r1.endTimeUnixNano, r1.startTimeUnixNano);
      assert.equal(r2.endTimeUnixNano, r2.startTimeUnixNano);
      await traces.close();
    });
  } finally {
    hrtime.mock.restore();
  }
});
