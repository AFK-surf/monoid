// GET /overview's processes' memory: overviews asked at once (every device told the same change) share one measuring,
// kept a few seconds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { overview } from "../src/api/overview.ts";
import { platform } from "../src/platform/index.ts";
import { Store } from "../src/store/store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const viewerOf = (email: string, role: string, workspace: string, home: boolean) =>
  ({ sub: `s-${email}`, email, name: email, role, workspace, device: "d", home });

/// A station of a real store whose clock the test holds.
function station() {
  const store = Store.open(":memory:");
  let now = 1_000_000;
  store.now = () => now;
  const hub: any = { processes: () => [], config: () => ({ dataDir: "/" }) };
  const accounts: any = { profilesView: () => [], loginsView: () => [], apiProviders: () => [], machineLogins: () => [], decisionModels: () => ["m"] };
  const deps = { store, hub, accounts, cloud: { state: null } as any, config: () => ({ connects: [] }) };
  return {
    store,
    ask: (viewer: ReturnType<typeof viewerOf>) => overview(deps, viewer, "en") as Promise<any>,
    advance: (ms: number) => { now += ms; },
  };
}

/// Lets every overview under way run up to what it waits on.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("overviews asked at once once the processes' memory is old measure it once", async () => {
  const s = station();
  const original = platform.groupMemory;
  let measured = 0;
  let answer = deferred<Map<number, number>>();
  platform.groupMemory = (pgids: number[]) => { measured++; assert.deepEqual(pgids, [7]); return answer.promise; };
  try {
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any];
    const member = (email: string) => viewerOf(email, "member", "w1", false);
    const first = Promise.all(["a@x", "b@x", "c@x"].map((e) => s.ask(member(e))));
    await settle();
    assert.equal(measured, 1);
    answer.resolve(new Map([[7, 2048]]));
    for (const r of await first) assert.equal(r.processes[0].rssMb, 2);
    // Within the five seconds: kept.
    await s.ask(member("d@x"));
    assert.equal(measured, 1);
    // Older: measured again, once for all asking at once.
    s.advance(5_000);
    answer = deferred();
    const second = Promise.all(["a@x", "b@x"].map((e) => s.ask(member(e))));
    await settle();
    assert.equal(measured, 2);
    answer.resolve(new Map([[7, 4096]]));
    for (const r of await second) assert.equal(r.processes[0].rssMb, 4);
  } finally {
    platform.groupMemory = original;
    s.store.close();
  }
});

test("an overview says no automatic decisions, and archiving as never reviewed", async () => {
  const s = station();
  try {
    const got = await s.ask(viewerOf("a@x", "owner", "w1", true));
    assert.equal(got.automaticDecisions, undefined);
    assert.equal(got.archiving.reviewed, false);
  } finally { s.store.close(); }
});
