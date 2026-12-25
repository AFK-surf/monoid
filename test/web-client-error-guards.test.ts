import assert from "node:assert/strict";
import test from "node:test";
import { ClientErrors, ErrorGate, fatalText, thrownText, WEB_FATAL } from "../web/src/app/client-error.ts";

test("thrownText and fatalText handle null-prototype objects, blank names, and throwing getters without throwing", () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  assert.equal(thrownText(nullProto), "[object Object]");

  assert.equal(thrownText({ name: "", message: "boom" }), "Error: boom");
  assert.equal(thrownText({ name: "   ", message: "boom" }), "Error: boom");

  const throwingMessage = {};
  Object.defineProperty(throwingMessage, "message", {
    get() { throw new Error("unreadable"); },
  });
  assert.equal(thrownText(throwingMessage), "[object Object]");

  const throwingPrimitive = {
    [Symbol.toPrimitive]() { throw new Error("cannot convert"); },
  };
  assert.equal(thrownText(throwingPrimitive), "[object Object]");

  const throwingAll = Object.create(null) as Record<PropertyKey, unknown>;
  Object.defineProperty(throwingAll, Symbol.toStringTag, {
    get() { throw new Error("tag failed"); },
  });
  assert.equal(thrownText(throwingAll), "");

  const badEvent = new Event("invar:fatal");
  Object.defineProperty(badEvent, "detail", {
    get() { throw new Error("detail failed"); },
  });
  assert.equal(fatalText(badEvent), null);
});

test("ErrorGate recovers from backward wall-clock jumps and ignores non-finite timestamps", () => {
  const gate = new ErrorGate(60_000, 64);
  assert.equal(gate.pass("web_error", "Error: boom", 100_000), "Error: boom");
  assert.equal(gate.pass("web_error", "Error: boom", 159_999), null);

  // Wall clock jumps backward (e.g. NTP adjustment): must not suppress for the jump plus windowMs.
  assert.equal(gate.pass("web_error", "Error: boom", 50_000), "Error: boom");
  assert.equal(gate.pass("web_error", "Error: boom", 109_999), null);
  assert.equal(gate.pass("web_error", "Error: boom", 110_000), "Error: boom");

  // Non-finite timestamps must pass without poisoning future suppression timestamps.
  assert.equal(gate.pass("web_error", "Error: nan", Number.NaN), "Error: nan");
  assert.equal(gate.pass("web_error", "Error: nan", 1_000), "Error: nan");
  assert.equal(gate.pass("web_error", "Error: nan", 1_001), null);
});

test("ClientErrors survives throwing post(), retains pending WEB_FATAL, and does not burn the suppression window", () => {
  const now = 10_000;
  const errors = new ClientErrors(new ErrorGate(60_000, 64), () => now);
  const sent: [string, string][] = [];
  const throwingPost = () => { throw new Error("worker terminated"); };
  const goodPost = (source: string, summary: string) => { sent.push([source, summary]); };

  // Non-fatal report with throwing post must not crash or burn cooldown.
  assert.doesNotThrow(() => errors.report(throwingPost, "web_error", "TypeError: failed"));
  errors.report(goodPost, "web_error", "TypeError: failed");
  assert.deepEqual(sent, [["web_error", "TypeError: failed"]]);

  // Queued fatal flushed to a dead worker must not throw, must remain pending, and must flush cleanly to the next worker.
  errors.report(null, WEB_FATAL, "RuntimeError: unreachable");
  assert.equal(errors.pending, true);
  assert.doesNotThrow(() => errors.flush(throwingPost));
  assert.equal(errors.pending, true, "failed flush must keep WEB_FATAL pending for the next worker");

  errors.flush(goodPost);
  assert.equal(errors.pending, false);
  assert.deepEqual(sent, [
    ["web_error", "TypeError: failed"],
    ["web_fatal", "RuntimeError: unreachable"],
  ]);

  // Immediate duplicate after successful delivery is still gated.
  errors.report(goodPost, WEB_FATAL, "RuntimeError: unreachable");
  assert.equal(sent.length, 2);
});

test("ClientErrors ignores blank-summary WEB_FATAL messages so they never clobber a real queued fatal", () => {
  const errors = new ClientErrors(new ErrorGate(), () => 0);
  const sent: [string, string][] = [];
  const post = (source: string, summary: string) => { sent.push([source, summary]); };

  errors.report(null, WEB_FATAL, "   \n  at stack");
  assert.equal(errors.pending, false, "unsummarizable fatal must not mark pending");

  errors.report(null, WEB_FATAL, "Error: real crash");
  errors.report(null, WEB_FATAL, "   \n  at stack");
  assert.equal(errors.pending, true);
  errors.flush(post);
  assert.deepEqual(sent, [["web_fatal", "Error: real crash"]]);
});
