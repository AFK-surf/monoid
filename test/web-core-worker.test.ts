import assert from "node:assert/strict";
import test from "node:test";

class MemoryStorage {
  #m = new Map<string, string>();
  getItem(k: string) { return this.#m.has(k) ? this.#m.get(k)! : null; }
  setItem(k: string, v: string) { this.#m.set(k, String(v)); }
  removeItem(k: string) { this.#m.delete(k); }
}

(globalThis as unknown as { localStorage?: MemoryStorage }).localStorage = new MemoryStorage();
const { CoreWorker } = await import("../web/src/app/core-worker.ts");
const { HANDOVER } = await import("../web/src/app/handover.ts");
const { handedOn } = await import("../web/src/login/handed.ts");

const lin = { sub: "s1", email: "lin@example.com", name: "Lin", picture: "", access: "a1", refresh: "r1", accessExpires: 1 };
const put = (list: unknown[]) => localStorage.setItem("stillfail.signedIn", JSON.stringify(list));

class FakeWorker {
  posted: unknown[] = [];
  terminated = false;
  throwOnPost = false;
  postMessage(m: unknown) {
    if (this.throwOnPost) throw new Error("port closed");
    this.posted.push(m);
  }
  terminate() { this.terminated = true; }
}

test("start() called while suspended after a prior worker failure defers startup until resume and migrates pending accounts", async () => {
  put([lin]);
  const cores = new CoreWorker<FakeWorker>();
  const made: FakeWorker[] = [];
  const make = () => { const w = new FakeWorker(); made.push(w); return w; };

  const first = cores.start(make)!;
  cores.ended(first);
  await cores.handOver;
  assert.equal(cores.current, null);
  assert.deepEqual(handedOn(), [lin]);

  cores.suspend();
  // Restart requested while the page is frozen: must stay deferred until resume.
  assert.equal(cores.start(make), null);
  assert.equal(made.length, 1, "must not construct a worker while suspended");

  const deferredReady = cores.ready;
  let readySettled = false;
  void deferredReady.then(() => { readySettled = true; });
  await Promise.resolve();
  assert.equal(readySettled, false, "deferred start readiness stays pending until the resumed worker is ready");

  const rejoined: string[] = [];
  cores.resume((id) => rejoined.push(id));
  assert.equal(made.length, 2, "resume must start the deferred worker");
  assert.equal(rejoined.length, 1);
  const second = made[1]!;
  assert.equal(cores.current, second);
  assert.deepEqual(second.posted, [
    { join: true, rejoinId: rejoined[0] },
    { id: HANDOVER, call: "migrate", params: { accounts: [lin] } },
  ]);

  cores.heard({ id: HANDOVER }, second);
  await cores.handOver;
  assert.deepEqual(handedOn(), []);

  cores.markReady(second);
  await deferredReady;
  assert.equal(readySettled, true);
  assert.equal(cores.isReady, true);
  cores.stop();

  // Stopping while still suspended cancels a deferred start and releases readiness.
  const cancelled = new CoreWorker<FakeWorker>();
  let cancelledMade = 0;
  cancelled.suspend();
  assert.equal(cancelled.start(() => { cancelledMade++; return new FakeWorker(); }), null);
  const cancelledReady = cancelled.ready;
  cancelled.stop();
  await cancelledReady;
  cancelled.resume(() => assert.fail("stopped deferred start must not rejoin"));
  assert.equal(cancelledMade, 0);
  assert.equal(cancelled.current, null);
  put([]);
});

test("resume() after an already-ready worker creates a fresh pending ready promise for the replacement worker", async () => {
  put([]);
  const cores = new CoreWorker<FakeWorker>();
  const made: FakeWorker[] = [];
  const make = () => { const w = new FakeWorker(); made.push(w); return w; };

  const first = cores.start(make)!;
  cores.markReady(first);
  await cores.ready;
  assert.equal(cores.isReady, true);

  cores.suspend();
  assert.equal(cores.isReady, false);

  cores.resume(() => {});
  const second = made[1]!;
  assert.equal(cores.current, second);
  assert.equal(cores.isReady, false);

  let settled = false;
  const resumedReady = cores.ready;
  void resumedReady.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, "cores.ready must wait for the replacement worker to become ready");

  cores.markReady(second);
  await resumedReady;
  assert.equal(settled, true);
  assert.equal(cores.isReady, true);
  cores.stop();
});

test("a throwing onReady subscriber does not block other subscribers, ready resolution, or handover rejoin", async () => {
  put([lin]);
  const cores1 = new CoreWorker<FakeWorker>();
  const calls1: string[] = [];
  cores1.onReady(() => { calls1.push("bad"); throw new Error("subscriber failed"); });
  cores1.onReady(() => { calls1.push("good"); });

  const w1 = cores1.start(() => new FakeWorker())!;
  assert.doesNotThrow(() => cores1.markReady(w1));
  await cores1.ready;
  assert.equal(cores1.isReady, true);
  assert.deepEqual(calls1, ["bad", "good"]);
  cores1.stop();

  const cores2 = new CoreWorker<FakeWorker>();
  const calls2: string[] = [];
  cores2.onReady(() => { calls2.push("bad"); throw new Error("subscriber failed"); });
  cores2.onReady(() => { calls2.push("good"); });

  const w2 = cores2.start(() => new FakeWorker())!;
  assert.equal(w2.posted.length, 1);
  assert.doesNotThrow(() => cores2.heard({ rejoin: true }, w2));
  await cores2.ready;
  assert.equal(cores2.isReady, true);
  assert.deepEqual(calls2, ["bad", "good"]);
  assert.deepEqual(w2.posted, [
    { id: HANDOVER, call: "migrate", params: { accounts: [lin] } },
    { id: HANDOVER, call: "migrate", params: { accounts: [lin] } },
  ]);
  cores2.stop();
  put([]);
});

test("synchronous postMessage failure during start() cleans up the worker and lets a retry succeed", async () => {
  put([lin]);
  const cores = new CoreWorker<FakeWorker>();
  const broken = new FakeWorker();
  broken.throwOnPost = true;

  assert.throws(() => cores.start(() => broken), /port closed/);
  assert.equal(broken.terminated, true, "broken worker must be terminated on start() failure");
  assert.equal(cores.current, null);
  assert.equal(cores.isReady, false);
  await cores.ready;
  assert.deepEqual(handedOn(), [lin], "accounts remain for the next worker");

  const healthy = cores.start(() => new FakeWorker())!;
  assert.deepEqual(healthy.posted, [{ id: HANDOVER, call: "migrate", params: { accounts: [lin] } }]);
  cores.heard({ id: HANDOVER }, healthy);
  await cores.handOver;
  assert.deepEqual(handedOn(), []);
  cores.stop();
  put([]);
});
