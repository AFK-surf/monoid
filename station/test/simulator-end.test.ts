// Simulator capture-end handling across `Simulators`, `Simulator`, `ScreenHub`, and `answerScreen`
// (no sleeps or wall-clock waits: fake `simctl`, deferred promises, injected `after`, `testClock`).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { HelperApp } from "../src/helper/app.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import { FrameIn, KIND, answerScreen } from "../src/mesh/screens.ts";
import { ALPN, Reader, writeLine } from "../src/mesh/serve.ts";
import { tr } from "../src/ops/i18n.ts";
import { RESTARTS_MOST, STEADY, TOGETHER } from "../src/screens/capture-strikes.ts";
import { HelperView } from "../src/screens/desktop.ts";
import { ScreenHub } from "../src/screens/hub.ts";
import { type After, END_CHECK_MS, type Run, SIMCTL, Simulator, Simulators } from "../src/screens/simulator.ts";
import type { Frame, ScreenInput, ScreenSource, ScreenView } from "../src/screens/source.ts";
import { testClock } from "./hub-fakes.ts";
import { memoryMesh } from "./memory-mesh.ts";

const member: Viewer = { sub: "u1", email: "pat@example.com", name: "Pat", role: "member", workspace: "w", device: "d" };
const UDID = "01234567-89AB-CDEF-0000-123456789ABC";
const bootedJson = (udid = UDID) =>
  JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [{ udid, state: "Booted", name: "iPhone 16", lastUsedAt: "2026-01-01T00:00:00.000Z" }],
    },
  });
const emptyJson = JSON.stringify({ devices: {} });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class OneFrameView implements ScreenView {
  #sent = false;
  #closed = false;
  readonly #gate: Promise<void> | null;
  readonly #why?: string;
  readonly #resolveEnded: (() => void) | null;
  readonly ended?: Promise<void>;
  constructor(gate: Promise<void> | null = null, why?: string, manualEnded = false) {
    this.#gate = gate;
    this.#why = why;
    if (manualEnded) {
      let res!: () => void;
      this.ended = new Promise<void>((r) => (res = r));
      this.#resolveEnded = res;
    } else {
      this.#resolveEnded = null;
    }
  }
  signalEnded() {
    this.#resolveEnded?.();
  }
  async next(): Promise<Frame | null> {
    if (this.#closed) return null;
    if (!this.#sent) {
      this.#sent = true;
      return { config: { codec: "jpeg", width: 16, height: 16 }, key: true, ts: 1000, data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    }
    if (this.#gate !== null) await this.#gate;
    if (this.#closed) return null;
    return null;
  }
  keyframe() {}
  async input(_e: ScreenInput) {}
  why() {
    return this.#why;
  }
  close() {
    this.#closed = true;
    this.#resolveEnded?.();
  }
}

function fakeAfter() {
  const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  let waitNext: (() => void) | null = null;
  const after: After = (ms, f) => {
    const entry = { ms, fire: () => { if (!entry.cancelled) f(); }, cancelled: false };
    timers.push(entry);
    waitNext?.();
    waitNext = null;
    return () => { entry.cancelled = true; };
  };
  const nextTimer = (count: number) =>
    timers.length >= count ? Promise.resolve(timers[count - 1]!) : new Promise<typeof timers[number]>((r) => (waitNext = () => r(timers[count - 1]!)));
  return { after, timers, nextTimer };
}

async function openView(hub: ScreenHub, path: string, clock?: ReturnType<typeof testClock>["clock"]) {
  const mesh = memoryMesh();
  const station = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const device = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const accepting = station.accept();
  const conn = await device.connect({ id: station.id() }, ALPN);
  const stream = await conn.openBi();
  await writeLine(stream, { method: "POST", path, headers: { "stillfail-lang": "en", "stillfail-build": "0.1.0" }, screen: { maxWidth: 1920, maxHeight: 1080, codecs: ["jpeg"], control: true } });
  const incoming = (await accepting)!.acceptBi();
  const theirs = (await incoming)!;
  const heard = new Reader(theirs);
  const head = await heard.line();
  const served = answerScreen(hub, theirs, heard.carry, head, member, () => true, clock);
  const client = new Reader(stream);
  await client.line();
  return { stream, theirs, served, frames: new FrameIn(stream, client.carry) };
}

async function restStates(frames: FrameIn): Promise<any[]> {
  const states: any[] = [];
  for (let got = await frames.next(); got !== null; got = await frames.next()) {
    if (got.kind === KIND.state) states.push(JSON.parse(got.payload.toString("utf8")));
  }
  return states;
}

function makeRig(run: Run, after?: After) {
  const hub = new ScreenHub();
  const sims = new Simulators({ screens: hub, helper: {} as HelperApp, devices: "/nonexistent-sim-test-dir", run, after });
  return { hub, sims };
}

function attachView(source: ScreenSource, gate: Promise<void> | null = null, why?: string) {
  source.open = async () => new OneFrameView(gate, why);
}

test("simulator capture end: 3 quick ends reopen silently, 4th says failed with fallback reason, steady resets", async () => {
  let calls = 0;
  const run: Run = async (file, args) => {
    if (file === SIMCTL && args[2] === "devices") {
      calls++;
      return bootedJson();
    }
    throw new Error("no devicetypes");
  };
  const { hub, sims } = makeRig(run);
  const tc = testClock();
  await sims.start();
  const sim = hub.get(`simulator:${UDID}`) as Simulator;
  assert.ok(sim);

  for (let i = 0; i < RESTARTS_MOST; i++) {
    attachView(sim);
    const v = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
    const states = await restStates(v.frames);
    await v.served;
    assert.equal(states.some((s) => "ended" in s), false, `quick end ${i + 1} must be silent`);
    await tc.adjust(5_000);
  }
  attachView(sim);
  const v4 = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  const s4 = await restStates(v4.frames);
  await v4.served;
  assert.deepEqual(s4.at(-1), { ended: tr("en", "station.screen.failed", { said: "the capture ended" }) });
  assert.equal(calls, 1 + RESTARTS_MOST + 1);

  const gate = deferred<void>();
  attachView(sim, gate.promise);
  const vs = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  await tc.adjust(STEADY);
  gate.resolve();
  const ss = await restStates(vs.frames);
  await vs.served;
  assert.equal(ss.some((s) => "ended" in s), false, "steady capture reopens silently");

  attachView(sim, null, "helper exited");
  const afterSteady = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  const sa = await restStates(afterSteady.frames);
  await afterSteady.served;
  assert.equal(sa.some((s) => "ended" in s), false, "quick end after steady reopens silently");
  sims.close();
});

test("simulator capture end: timeout, failure, and missing devices object say failed without counting or removing", async () => {
  let mode: "booted" | "fail" | "missing" | "hang" = "booted";
  let hang: ReturnType<typeof deferred<string>> | null = null;
  const run: Run = async (file, args) => {
    if (file === SIMCTL && args[2] === "devices") {
      if (mode === "fail") throw new Error("simctl boom");
      if (mode === "missing") return "{}";
      if (mode === "hang") {
        hang = deferred<string>();
        return hang.promise;
      }
      return bootedJson();
    }
    throw new Error("no devicetypes");
  };
  const timers = fakeAfter();
  const rig = makeRig(run, timers.after);
  const tc = testClock();
  await rig.sims.start();
  const sim = rig.hub.get(`simulator:${UDID}`) as Simulator;

  // Failed read: failed, NOT counted, simulator stays.
  mode = "fail";
  attachView(sim);
  const vf = await openView(rig.hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  assert.match((await restStates(vf.frames)).at(-1)?.ended ?? "", /simctl did not list/);
  await vf.served;
  assert.equal(rig.hub.get(sim.id), sim);
  await tc.adjust(5_000);

  // `{}` (missing devices object): failed, NOT counted, NOT gone, simulator stays.
  mode = "missing";
  attachView(sim);
  const vm = await openView(rig.hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  assert.match((await restStates(vm.frames)).at(-1)?.ended ?? "", /simctl did not list/);
  await vm.served;
  assert.equal(rig.hub.get(sim.id), sim);
  await tc.adjust(5_000);

  // Timeout: fire 5 s deadline synchronously; late rejection must not crash.
  const beforeHang = timers.timers.length;
  mode = "hang";
  attachView(sim);
  const vt = await openView(rig.hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  const deadline = await timers.nextTimer(beforeHang + 1);
  assert.equal(deadline.ms, END_CHECK_MS);
  deadline.fire();
  assert.match((await restStates(vt.frames)).at(-1)?.ended ?? "", /in time/);
  await vt.served;
  assert.equal(rig.hub.get(sim.id), sim);
  hang!.reject(new Error("late failure"));
  await new Promise((r) => setImmediate(r));
  await tc.adjust(5_000);

  // None of fail / `{}` / timeout counted a strike: all 3 quick ends still reopen silently.
  mode = "booted";
  for (let i = 0; i < RESTARTS_MOST; i++) {
    attachView(sim);
    const v = await openView(rig.hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
    assert.equal((await restStates(v.frames)).some((s) => "ended" in s), false, `quick end ${i + 1} still reopens`);
    await v.served;
    await tc.adjust(5_000);
  }
  rig.sims.close();
});

test("simulator capture end: probe does not wait on in-flight refresh; empty devices says gone and clears strikes on reboot", async () => {
  let mode: "booted" | "empty" = "booted";
  let seq = 0;
  const inFlight = deferred<string>();
  const rig = makeRig(async (file, args) => {
    if (file === SIMCTL && args[2] === "devices") {
      seq++;
      if (seq === 2) return inFlight.promise;
      return mode === "empty" ? emptyJson : bootedJson();
    }
    throw new Error("no devicetypes");
  });
  await rig.sims.start();
  const sim = rig.hub.get(`simulator:${UDID}`) as Simulator;
  // Refresh #2 is stuck returning "booted" later; capture-end check runs its own probe and finishes immediately with "gone".
  const refresh2 = rig.sims.refresh();
  mode = "empty";
  assert.equal(await sim.reopenAfter(20_000, 19_900, new AbortController().signal), "gone");
  assert.equal(rig.hub.get(`simulator:${UDID}`), undefined);
  assert.equal(seq, 3);
  inFlight.resolve(bootedJson());
  await refresh2;

  // Re-boot gives a fresh Simulator with clean strikes, kept across refresh while booted.
  mode = "booted";
  await rig.sims.refresh();
  const sim2 = rig.hub.get(`simulator:${UDID}`) as Simulator;
  assert.ok(sim2);
  assert.notEqual(sim2, sim);
  for (let i = 0; i < RESTARTS_MOST; i++) {
    assert.equal(await sim2.reopenAfter(30_000 + i * 5_000, 29_900 + i * 5_000, new AbortController().signal), "reopen");
  }
  await rig.sims.refresh();
  assert.equal(rig.hub.get(`simulator:${UDID}`), sim2);
  assert.deepEqual(await sim2.reopenAfter(50_000, 49_900, new AbortController().signal), { failed: "" });
  rig.sims.close();
});

test("simulator capture end: an older empty answer does not end what a later look still lists", async () => {
  const older = deferred<string>();
  let seq = 0;
  const rig = makeRig(async (file, args) => {
    if (file === SIMCTL && args[2] === "devices") return ++seq === 2 ? older.promise : bootedJson();
    throw new Error("no devicetypes");
  });
  await rig.sims.start();
  const sim = rig.hub.get(`simulator:${UDID}`) as Simulator;
  const verdict = sim.reopenAfter(20_000, 19_900, new AbortController().signal);
  await rig.sims.refresh();
  older.resolve(emptyJson);
  assert.equal(await verdict, "reopen");
  assert.equal(rig.hub.get(sim.id), sim);
  assert.equal(seq, 3);
  rig.sims.close();
});

test("simulator capture end: broken link skips simctl; client leave starts no extra simctl; station stop avoids gone; views ending at once count once even if drained late", async () => {
  let calls = 0;
  const hang = deferred<string>();
  const hangStarted = deferred<void>();
  let mode: "booted" | "hang" = "booted";
  const run: Run = async (file, args) => {
    if (file === SIMCTL && args[2] === "devices") {
      calls++;
      if (mode === "hang") {
        hangStarted.resolve();
        return hang.promise;
      }
      return bootedJson();
    }
    throw new Error("no devicetypes");
  };
  const { hub, sims } = makeRig(run);
  const tc = testClock();
  await sims.start();
  const sim = hub.get(`simulator:${UDID}`) as Simulator;

  // Broken link before capture ends: simctl NOT called.
  const gate = deferred<void>();
  attachView(sim, gate.promise);
  const broken = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  await broken.stream.reset(0);
  gate.resolve();
  await broken.served;
  assert.equal(calls, 1, "broken link must not call simctl");

  // Client leaves while in-flight refresh is blocked AND capture-end probe hangs: no extra simctl runs afterwards.
  const callsBeforeLeave = calls;
  mode = "hang";
  attachView(sim);
  const vl = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  await hangStarted.promise;
  const callsDuringHang = calls;
  assert.equal(callsDuringHang, callsBeforeLeave + 1);
  await vl.stream.reset(0);
  await vl.served;
  hang.resolve(bootedJson());
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, callsDuringHang, "client leave must not trigger a queued simctl call");

  // Short-lived view whose `ended` fires at +1 s, then drain waits STEADY (30 s): still counts as a quick end, NOT steady!
  // Plus two views whose `ended` fires together while one finishes draining 10 s later: counted ONCE.
  mode = "booted";
  const gateA = deferred<void>();
  const gateB = deferred<void>();
  const viewA = new OneFrameView(gateA.promise, undefined, true);
  const viewB = new OneFrameView(gateB.promise, undefined, true);
  let nextIdx = 0;
  sim.open = async () => (nextIdx++ === 0 ? viewA : viewB);
  const va = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  const vb = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  await tc.adjust(1_000);
  viewA.signalEnded();
  viewB.signalEnded();
  gateA.resolve();
  assert.equal((await restStates(va.frames)).some((s) => "ended" in s), false);
  await va.served;
  // View B drains much later (past TOGETHER and STEADY).
  await tc.adjust(STEADY + 5_000);
  gateB.resolve();
  assert.equal((await restStates(vb.frames)).some((s) => "ended" in s), false);
  await vb.served;
  // Both views counted as ONE quick end (not steady reset, not 2 strikes): 2 more reopen, the 3rd says failed!
  for (let i = 0; i < 2; i++) {
    attachView(sim);
    const v = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
    assert.equal((await restStates(v.frames)).some((s) => "ended" in s), false);
    await v.served;
    await tc.adjust(5_000);
  }
  attachView(sim);
  const vf = await openView(hub, `/admin/api/screens/${encodeURIComponent(sim.id)}/view`, tc.clock);
  assert.equal((await restStates(vf.frames)).at(-1)?.ended, tr("en", "station.screen.failed", { said: "the capture ended" }));
  await vf.served;

  // Station stopping during the read: ended "stopping", never "gone".
  const stopHang = deferred<string>();
  const stopStarted = deferred<void>();
  const { hub: hub2, sims: sims2 } = makeRig(async (file, args) => {
    if (file === SIMCTL && args[2] === "devices") {
      if (mode === "hang") {
        stopStarted.resolve();
        return stopHang.promise;
      }
      return bootedJson();
    }
    throw new Error("no devicetypes");
  });
  mode = "booted";
  await sims2.start();
  const s2 = hub2.get(`simulator:${UDID}`) as Simulator;
  mode = "hang";
  attachView(s2);
  const vs = await openView(hub2, `/admin/api/screens/${encodeURIComponent(s2.id)}/view`);
  await stopStarted.promise;
  hub2.close();
  assert.deepEqual((await restStates(vs.frames)).at(-1), { ended: "stopping" });
  await vs.served;
  stopHang.resolve(emptyJson);
  sims2.close();
  sims.close();
});

test("desktop capture end stays unchanged", async () => {
  const hub = new ScreenHub();
  const desktop: ScreenSource = {
    id: "desktop",
    kind: "desktop",
    title: () => "Mac",
    size: () => ({ width: 16, height: 16 }),
    open: async () => new OneFrameView(null, "display vanished"),
  };
  hub.add(desktop);
  const v = await openView(hub, "/admin/api/screens/desktop/view");
  const states = await restStates(v.frames);
  await v.served;
  assert.deepEqual(states.at(-1), { ended: tr("en", "station.screen.captureEnded", { said: "display vanished" }) });
});

test("a helper's view says its capture ended as its connection closes, with no picture asked", async () => {
  const pipe = Object.assign(new EventEmitter(), { write() {}, destroy() {} });
  const view = new HelperView("jpeg", pipe, () => {});
  let ended = false;
  void view.ended.then(() => (ended = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(ended, false);
  pipe.emit("close");
  await new Promise((r) => setImmediate(r));
  assert.equal(ended, true);
});
