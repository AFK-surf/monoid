import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Effect, SubscriptionRef } from "effect";
import { log } from "../src/ops/log.ts";
import { isPowerPaused, parsePowerLine, watchDarkWake } from "../src/ops/power.ts";

test("power lines distinguish full wake, dark wake and unsupported monitors", () => {
  for (const state of ["full", "sleep", "dark"] as const) {
    assert.deepEqual(parsePowerLine(JSON.stringify({ state })), { state, supported: true });
    assert.equal(isPowerPaused(state), state !== "full");
  }
  assert.deepEqual(parsePowerLine('{"state":"full","supported":false}'), { state: "full", supported: false });
  for (const bad of ["", "null", "{}", '{"state":"off"}', '{"state":"dark","supported":1}']) assert.equal(parsePowerLine(bad), null);
});

test("power helper handles split lines, EOF, errors and close without leaving the station paused", async (t) => {
  const warnings = t.mock.method(log, "warn", () => {});
  for (const end of ["error", "exit", "close", "eof"]) {
    warnings.mock.resetCalls();
    const paused = Effect.runSync(SubscriptionRef.make(false));
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const handle = watchDarkWake({ paused, supported: true, ignore: "0", launch: () => child });
    child.stdout.write('{"state":"da');
    child.stdout.write('rk"}\n');
    await handle.ready;
    assert.equal(SubscriptionRef.getUnsafe(paused), true);
    child.stdout.write('{"state":"full"}\n');
    assert.equal(SubscriptionRef.getUnsafe(paused), false);
    child.stdout.write('{"state":"sleep"}\n');
    assert.equal(SubscriptionRef.getUnsafe(paused), true);
    if (end === "close") handle.close();
    else if (end === "eof") {
      const ended = new Promise<void>((resolve) => child.stdout.once("end", resolve));
      child.stdout.end();
      await ended;
    } else child.emit(end);
    assert.equal(SubscriptionRef.getUnsafe(paused), false);
    handle.close();
    child.emit("exit");
    assert.equal(warnings.mock.callCount(), end === "close" ? 0 : 1);
    assert.ok(child.stdin.writableEnded);
  }
});

test("disabled and unsupported platforms skip launch, failed launch leaves service available", () => {
  let launches = 0;
  const paused = Effect.runSync(SubscriptionRef.make(false));
  const launch = () => { launches++; throw new Error("missing reader"); };
  watchDarkWake({ paused, supported: false, launch }).close();
  watchDarkWake({ paused, supported: true, ignore: "1", launch }).close();
  assert.equal(launches, 0);
  watchDarkWake({ paused, supported: true, ignore: "0", launch }).close();
  assert.equal(launches, 1);
  assert.equal(SubscriptionRef.getUnsafe(paused), false);
});
