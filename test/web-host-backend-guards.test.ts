import assert from "node:assert/strict";
import test from "node:test";
import { createHostBackendTracker } from "../web/src/app/host-backend.ts";

test("parseBackendDetail falls back from pending/blank backend to kind and normalizes non-finite gen", () => {
  const tracker = createHostBackendTracker();

  tracker.onBackendEvent(
    new CustomEvent("invar:backend", {
      detail: { backend: "pending", kind: "webgl2", fallbackReason: "wgpu-unavailable", gen: Number.NaN },
    }),
  );
  assert.deepEqual(tracker.current(), {
    backend: "webgl2",
    fallbackReason: "wgpu-unavailable",
    gen: null,
  });

  tracker.onBackendEvent(
    new CustomEvent("invar:backend", {
      detail: { backend: "   ", kind: "webgpu", gen: Number.POSITIVE_INFINITY },
    }),
  );
  assert.deepEqual(tracker.current(), {
    backend: "webgpu",
    fallbackReason: null,
    gen: null,
  });

  tracker.onBackendEvent(
    new CustomEvent("invar:backend", {
      detail: { backend: "webgl2", gen: 3 },
    }),
  );
  assert.deepEqual(tracker.current(), {
    backend: "webgl2",
    fallbackReason: null,
    gen: 3,
  });
});

test("seedFromHost falls back to backendKind when backendInfo is pending, null, throws, or resolves via ready", async () => {
  // Case 1: sync backendInfo returns pending, backendKind returns webgl2.
  const t1 = createHostBackendTracker();
  t1.seedFromHost({
    backendInfo: () => ({ backend: "pending" }),
    backendKind: () => "webgl2",
  });
  assert.deepEqual(t1.current(), { backend: "webgl2", fallbackReason: null, gen: null });

  // Case 2: sync backendInfo throws, backendKind still seeds cleanly.
  const t2 = createHostBackendTracker();
  t2.seedFromHost({
    backendInfo: () => { throw new Error("info unavailable"); },
    backendKind: () => "webgpu",
  });
  assert.deepEqual(t2.current(), { backend: "webgpu", fallbackReason: null, gen: null });

  // Case 3: host.ready resolves undefined and host only implements backendKind (ready after startup).
  let kind: string | null = "pending";
  let resolveReady!: (v: unknown) => void;
  const ready = new Promise((r) => { resolveReady = r; });
  const t3 = createHostBackendTracker();
  t3.seedFromHost({
    ready,
    backendKind: () => kind,
  });
  assert.equal(t3.current(), null);

  kind = "webgl2";
  resolveReady(undefined);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(t3.current(), { backend: "webgl2", fallbackReason: null, gen: null });
});

test("onFatalEvent still runs onBootFailed when reportFatal or event.detail throws", () => {
  const tracker = createHostBackendTracker();

  // Case 1: reportFatal throws during cold boot fatal -> onBootFailed must still run.
  let bootFailed = 0;
  const ev = new CustomEvent("invar:fatal", {
    detail: { backend: "none", error: new Error("WebGL2 failed") },
  });
  const handled = tracker.onFatalEvent(ev, {
    firstFrameDrawn: true,
    reportFatal: () => { throw new Error("reporter broken"); },
    onBootFailed: () => { bootFailed++; },
  });
  assert.equal(handled, true);
  assert.equal(bootFailed, 1, "onBootFailed must still fire if reportFatal throws");

  // Case 2: hostile event whose detail getter throws before first frame -> must still fail boot.
  let coldFailed = 0;
  const hostile = new Event("invar:fatal");
  Object.defineProperty(hostile, "detail", {
    get() { throw new Error("detail unreadable"); },
  });
  const coldHandled = tracker.onFatalEvent(hostile, {
    firstFrameDrawn: false,
    reportFatal: () => undefined,
    onBootFailed: () => { coldFailed++; },
  });
  assert.equal(coldHandled, true);
  assert.equal(coldFailed, 1, "hostile detail getter before first frame must still run onBootFailed");
});

test("throwing onUpdate or event.detail keeps state updated and avoids unhandled rejections in seedFromHost", async () => {
  let resolveReady!: (v: unknown) => void;
  const ready = new Promise((r) => { resolveReady = r; });
  const tracker = createHostBackendTracker(() => {
    throw new Error("observer failed");
  });

  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    tracker.seedFromHost({ ready });
    resolveReady({ backend: "webgl2", fallbackReason: null });
    await new Promise<void>((done) => setImmediate(done));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  assert.deepEqual(rejections, [], "throwing onUpdate inside ready.then must not cause unhandledRejection");
  assert.deepEqual(tracker.current(), { backend: "webgl2", fallbackReason: null, gen: null });

  assert.doesNotThrow(() =>
    tracker.onBackendEvent(new CustomEvent("invar:backend", { detail: { backend: "webgpu", gen: 2 } })),
  );
  assert.deepEqual(tracker.current(), { backend: "webgpu", fallbackReason: null, gen: 2 });

  const badEvent = new Event("invar:backend");
  Object.defineProperty(badEvent, "detail", {
    get() { throw new Error("bad detail"); },
  });
  assert.doesNotThrow(() => tracker.onBackendEvent(badEvent));
  assert.deepEqual(tracker.current(), { backend: "webgpu", fallbackReason: null, gen: 2 });
});
