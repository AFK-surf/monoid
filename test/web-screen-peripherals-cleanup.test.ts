import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ScreenPeripherals, padGone, padInput, type PadRead } from "../web/src/app/screen-peripherals.ts";

function patchGlobals(t: TestContext, globals: Record<string, unknown>) {
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}

test("async exitPointerLock and cross-view lock switches release held pointer buttons synchronously", (t) => {
  const canvas = { requestPointerLock: () => undefined };
  let exits = 0;
  const doc = new class extends EventTarget {
    pointerLockElement: typeof canvas | null = null;
    // Real browsers release pointer lock asynchronously on a later task.
    exitPointerLock(): void { exits++; }
  }();
  const win = new EventTarget();
  patchGlobals(t, { document: doc, addEventListener: win.addEventListener.bind(win) });

  const inputs: Array<{ view: string; input: Record<string, unknown> }> = [];
  const page = new ScreenPeripherals({
    post: (message) => {
      const m = message as { call: string; params: { view: string; input: Record<string, unknown> } };
      if (m.call === "screen.input") inputs.push(m.params);
    },
    canvas: () => canvas as unknown as HTMLCanvasElement,
  });

  // Open two live views wanting pointer lock, lock view 1, hold left button.
  page.fromApp({ id: 1, call: "screen.view", params: { view: "v1" } });
  page.fromCore({ id: 1, value: { state: { phase: "live", control: true, pointerLock: true } } });
  page.fromApp({ id: 2, call: "screen.view", params: { view: "v2" } });
  page.fromCore({ id: 2, value: { state: { phase: "live", control: true, pointerLock: true } } });
  page.fromApp({ id: 3, call: "screen.input", params: { view: "v1", input: { t: "pointer", kind: "down", x: 0.5, y: 0.5, buttons: 1 } } });
  doc.pointerLockElement = canvas;
  doc.dispatchEvent(new Event("pointerlockchange"));

  win.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 0, buttons: 1, movementX: 0, movementY: 0 }));
  assert.deepEqual(inputs, [{ view: "v1", input: { t: "pointer", x: 0.5, y: 0.5, buttons: 1, relative: true, kind: "down" } }]);

  // Switching locked view while canvas already holds pointer lock must release v1's held button.
  page.fromApp({ id: 4, call: "screen.input", params: { view: "v2", input: { t: "pointer", kind: "down", x: 0.2, y: 0.3, buttons: 1 } } });
  assert.deepEqual(inputs.at(-1), { view: "v1", input: { t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0, relative: true } });

  // Hold button on v2, then stop() (as core.ts does right before terminating the worker on pagehide/suspend).
  win.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 0, buttons: 1, movementX: 0, movementY: 0 }));
  const countBeforeStop = inputs.length;
  page.stop();
  assert.equal(exits, 1);
  assert.equal(inputs.length, countBeforeStop + 1, "stop() must release held button synchronously before worker teardown");
  assert.deepEqual(inputs.at(-1), { view: "v2", input: { t: "pointer", kind: "up", x: 0.2, y: 0.3, buttons: 0, relative: true } });

  // Delayed async pointerlockchange must not emit a duplicate button-up.
  doc.pointerLockElement = null;
  doc.dispatchEvent(new Event("pointerlockchange"));
  assert.equal(inputs.length, countBeforeStop + 1);
});

test("keyboard lock retries after rejection and unlocks when fullscreen ends before lock settles", async (t) => {
  let lockCalls = 0;
  let unlockCalls = 0;
  let pendingLock = Promise.withResolvers<void>();
  const doc = new class extends EventTarget {
    fullscreenElement: object | null = {};
    visibilityState = "visible";
  }();
  const win = new EventTarget();
  patchGlobals(t, {
    document: doc,
    addEventListener: win.addEventListener.bind(win),
    navigator: {
      keyboard: {
        lock: () => {
          lockCalls++;
          return pendingLock.promise;
        },
        unlock: () => { unlockCalls++; },
      },
    },
  });

  const page = new ScreenPeripherals({ post: () => undefined, canvas: () => null });
  page.fromApp({ id: 1, call: "screen.view", params: { view: "v1" } });
  page.fromCore({ id: 1, value: { state: { phase: "live", control: true } } });
  assert.equal(lockCalls, 1);

  // Case 1: initial lock() rejects -> next sync() retries lock() instead of staying stuck in #keysLocked = true.
  pendingLock.reject(new Error("fullscreen settling"));
  await Promise.resolve();
  await Promise.resolve();

  pendingLock = Promise.withResolvers<void>();
  page.sync();
  assert.equal(lockCalls, 2, "failed keyboard lock must be retried on subsequent sync");

  // Case 2: fullscreen exits while lock() is still pending -> late resolution must immediately unlock().
  doc.fullscreenElement = null;
  doc.dispatchEvent(new Event("fullscreenchange"));
  const unlocksBeforeResolve = unlockCalls;
  pendingLock.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unlockCalls, unlocksBeforeResolve + 1, "stale keyboard lock resolution after exit must call unlock()");

  // Case 3: fullscreen exits and re-enters before an earlier lock settles -> stale resolution must NOT unlock the new lock.
  const firstLock = Promise.withResolvers<void>();
  pendingLock = firstLock;
  doc.fullscreenElement = {};
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(lockCalls, 3);

  doc.fullscreenElement = null;
  doc.dispatchEvent(new Event("fullscreenchange"));
  const secondLock = Promise.withResolvers<void>();
  pendingLock = secondLock;
  doc.fullscreenElement = {};
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(lockCalls, 4);

  const unlocksWhileRelocked = unlockCalls;
  firstLock.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unlockCalls, unlocksWhileRelocked, "stale resolution must not unlock a newer active lock");
  secondLock.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unlockCalls, unlocksWhileRelocked);
});

test("gamepads ignore out-of-range slots without spinning rAF, clamp non-finite triggers, and survive getGamepads throws", (t) => {
  const triggerInput = padInput({
    index: 0,
    connected: true,
    mapping: "standard",
    buttons: Array.from({ length: 8 }, (_, i) => ({
      pressed: false,
      value: i === 6 ? Number.NaN : i === 7 ? Number.POSITIVE_INFINITY : 0,
    })),
    axes: [Number.NaN, Number.NEGATIVE_INFINITY],
  });
  assert.equal(triggerInput.lt, 0, "NaN left trigger must normalize to 0");
  assert.equal(triggerInput.rt, 0, "Infinity right trigger must normalize to 0");
  assert.equal(triggerInput.lx, 0);
  assert.equal(triggerInput.ly, 0);

  let pads: Array<PadRead | null> = [{ index: 4, connected: true, mapping: "standard", buttons: [], axes: [] }];
  let throwGamepads = false;
  let nextFrame = 1;
  const frames = new Map<number, (at: number) => void>();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  patchGlobals(t, {
    document: doc,
    addEventListener: win.addEventListener.bind(win),
    navigator: {
      getGamepads: () => {
        if (throwGamepads) throw new DOMException("blocked by permissions policy", "SecurityError");
        return pads;
      },
    },
    requestAnimationFrame: (cb: (at: number) => void) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
  });

  const inputs: Array<{ view: string; input: unknown }> = [];
  const page = new ScreenPeripherals({
    post: (message) => {
      const m = message as { call: string; params: { view: string; input: unknown } };
      if (m.call === "screen.input") inputs.push(m.params);
    },
    canvas: () => null,
  });

  // Only index 4 connected: must not spin rAF loop at all.
  page.fromApp({ id: 1, call: "screen.view", params: { view: "v1" } });
  page.fromCore({ id: 1, value: { state: { phase: "live", control: true } } });
  assert.equal(frames.size, 0, "out-of-range gamepad slot must not start rAF polling");

  // Connect slot 0 alongside slot 4, run a frame, then unplug slot 0 leaving only slot 4.
  const pad0: PadRead = { index: 0, connected: true, mapping: "standard", buttons: [{ pressed: true, value: 1 }], axes: [] };
  pads = [pad0, { index: 4, connected: true, mapping: "standard", buttons: [], axes: [] }];
  win.dispatchEvent(new Event("gamepadconnected"));
  assert.equal(frames.size, 1);

  const runFrame = (at: number) => {
    const ready = [...frames.values()];
    frames.clear();
    for (const cb of ready) cb(at);
  };
  runFrame(1);
  assert.equal(frames.size, 1);

  pads = [{ index: 4, connected: true, mapping: "standard", buttons: [], axes: [] }];
  runFrame(2);
  assert.equal(frames.size, 0, "loop must stop once no in-range 0..3 gamepads remain");
  assert.deepEqual(inputs.at(-1), { view: "v1", input: padGone(0) });

  // Permissions-policy SecurityError from getGamepads must not crash sync().
  throwGamepads = true;
  assert.doesNotThrow(() => page.sync());
});

test("mic teardown stops remaining tracks and closes AudioContext even when one track.stop() throws", async (t) => {
  let track2Stopped = 0;
  let ctxClosed = 0;
  patchGlobals(t, {
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [
            { stop: () => { throw new Error("track already ended"); } },
            { stop: () => { track2Stopped++; } },
          ],
        }),
      },
    },
    AudioContext: class {
      state = "running";
      sampleRate = 48_000;
      destination = {};
      createMediaStreamSource() { return { connect: (node: { connect(): void }) => node }; }
      createScriptProcessor() { return { connect: () => undefined }; }
      async close() { ctxClosed++; }
    },
  });

  const page = new ScreenPeripherals({ post: () => undefined, canvas: () => null });
  page.fromApp({ id: 1, call: "screen.view", params: { view: "v1" } });
  page.fromApp({ id: 2, call: "screen.micOn", params: { view: "v1", on: true } });
  page.fromCore({ id: 1, value: { state: { phase: "live", control: true, mic: { available: true, active: true, epoch: 1 } } } });
  await new Promise<void>((done) => setImmediate(done));

  assert.doesNotThrow(() => page.stop());
  assert.equal(track2Stopped, 1, "second track must still be stopped");
  assert.equal(ctxClosed, 1, "AudioContext must still be closed");
  assert.equal(page.micView, null);
});
