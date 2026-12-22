import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Accounts } from "../src/accounts/index.ts";
import { AgyNoCatalog } from "../src/agents/agy.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { temp } from "./accounts-fakes.ts";
import { testClock } from "./hub-fakes.ts";

function fixture(t: TestContext, hold?: Promise<void>, random = () => 0.25, missing?: () => void) {
  const data = temp("agy-pacing");
  const profiles = Array.from({ length: 9 }, (_, i) => ({
    id: "p" + i, home: "homes/p" + i, runtime: i === 8 ? "codex" : "agy", access: { kind: "subscription" },
  }));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles, connects: [] }));
  const store = Store.open(":memory:", null);
  const time = testClock();
  const now = () => time.clock.currentTimeMillisUnsafe();
  const starts: string[] = [];
  const times: number[] = [];
  let running = 0;
  let peak = 0;
  const accounts = new Accounts({
    data, store, config: new ConfigFile(data), machine: null, clock: time.clock, random, following: () => true,
    check: async () => ({ state: "ok", detail: "", models: null, checkedAt: now() }),
    agy: () => missing && ({
      models() {
        missing();
        throw new AgyNoCatalog();
      },
    }),
    quota: async (p) => {
      starts.push(p.id);
      if (p.runtime === "agy") {
        times.push(now());
        peak = Math.max(peak, ++running);
        await hold;
        running--;
      }
      return { state: "ok", checkedAt: now(), detail: null, windows: [] };
    },
  });
  t.after(async () => { await accounts.close(); store.close(); });
  return { accounts, time, starts, times, peak: () => peak };
}

test("agy uses one slot per account, then the jittered period from each completion", async (t) => {
  const { accounts, time, times, starts, peak } = fixture(t);
  accounts.followed();
  await time.adjust(13_000);
  assert.deepEqual(times, [0]);
  assert.ok(starts.includes("p8"));
  await time.adjust(259_000);
  const first = [0, ...Array.from({ length: 7 }, (_, i) => (i + 1) * 37_500 + 9375)];
  assert.deepEqual(times, first);
  await time.adjust(277_500);
  assert.deepEqual(times, [...first, ...first.map((at) => at + 277_500)]);
  assert.equal(peak(), 1);
});

test("lent reads serialize, manual reads promote a queued account and Codex proceeds", async (t) => {
  const gate = Promise.withResolvers<void>();
  const { accounts, starts, peak } = fixture(t, gate.promise);
  const reads = ["p0", "p1", "p2"].map((id) => accounts.lentHealth(id));
  const manual = accounts.askedQuota("p2");
  await accounts.askedQuota("p8");
  assert.deepEqual(starts, ["p0", "p8"]);
  gate.resolve();
  await Promise.all([...reads, manual]);
  assert.deepEqual(starts, ["p0", "p8", "p2", "p1"]);
  assert.equal(peak(), 1);
});

test("manual refresh replaces a later slot with its own deadline", async (t) => {
  const { accounts, starts, time } = fixture(t);
  accounts.followed();
  await time.adjust(1);
  const id = starts.includes("p1") ? "p2" : "p1";
  await accounts.askedQuota(id);
  assert.ok(starts.includes(id));
  await time.adjust(272_000);
  assert.equal(starts.filter((entry) => entry === id).length, 1);
});

test("close releases the queue and cancels delayed reads", async (t) => {
  const gate = Promise.withResolvers<void>();
  const { accounts, starts, time } = fixture(t, gate.promise);
  accounts.followed();
  await time.adjust(1);
  const queued = accounts.askedQuota("p1");
  const manual = accounts.askedQuota("p2");
  const closing = accounts.close();
  await Promise.all([queued, manual]);
  gate.resolve();
  await closing;
  await time.adjust(600_000);
  assert.equal(starts.filter((id) => id !== "p8").length, 1);
});

test("a random sample of one stays inside the last slot", async (t) => {
  const { accounts, time, times } = fixture(t, undefined, () => 1);
  accounts.followed();
  await time.adjust(299_999);
  assert.deepEqual(times, [0, ...Array.from({ length: 7 }, (_, i) => (i + 2) * 37_500 - 1)]);
});

test("a manual empty-catalog check takes the next usage slot before background quota reads", async (t) => {
  const gate = Promise.withResolvers<void>();
  const catalog = Promise.withResolvers<void>();
  const { accounts, starts, peak } = fixture(t, gate.promise, undefined, catalog.resolve);
  const running = accounts.refreshQuota("p0");
  const waiting = accounts.refreshQuota("p1");
  const check = accounts.askedCheck("p2", "en", true);
  // The synchronous catalog failure queues the fallback before the first read can resume.
  await catalog.promise;
  assert.deepEqual(starts, ["p0"]);
  gate.resolve();
  await Promise.all([running, waiting, check]);
  assert.deepEqual(starts, ["p0", "p2", "p1"]);
  assert.equal(peak(), 1);
});
