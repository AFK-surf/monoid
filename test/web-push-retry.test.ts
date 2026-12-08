import assert from "node:assert/strict";
import test from "node:test";
import { PushSubscriber } from "../web/src/mbui/push.ts";

const settled = () => new Promise<void>((done) => setImmediate(done));

function ways(opts: { allowed?: boolean } = {}) {
  let online: (() => void) | null = null;
  const given: string[] = [];
  let keyFails = 0, subFails = 0, keys = 0;
  const w = {
    allowed: () => opts.allowed ?? true,
    key: async () => { keys++; if (keyFails > 0) { keyFails--; throw new TypeError("Failed to fetch"); } return "AQID"; },
    subscribe: async (key: Uint8Array) => { if (subFails > 0) { subFails--; throw new Error("AbortError"); } return { endpoint: "https://push.example/1", keys: { k: Array.from(key).join() } }; },
    give: (t: string) => given.push(t),
    onOnline: (f: () => void) => { online = f; },
  };
  return { w, given, online: () => online!(), failKey: (n: number) => { keyFails = n; }, failSub: (n: number) => { subFails = n; }, keys: () => keys };
}

test("a first subscription that failed for the network is made again as the browser is back online", async () => {
  const t = ways();
  t.failKey(1);
  const p = new PushSubscriber(t.w);
  await p.subscribe();
  assert.equal(p.waiting, true);
  assert.deepEqual(t.given, []);
  t.online();
  await settled();
  assert.equal(p.waiting, false);
  assert.deepEqual(t.given, [JSON.stringify({ endpoint: "https://push.example/1", keys: { k: "1,2,3" } })]);
});

test("the push service refusing for a moment is tried again online too, once", async () => {
  const t = ways();
  t.failSub(1);
  const p = new PushSubscriber(t.w);
  await p.subscribe();
  assert.equal(p.waiting, true);
  t.online();
  await settled();
  assert.equal(t.given.length, 1);
  const before = t.keys();
  t.online();
  await settled();
  assert.equal(t.keys(), before, "online again with nothing waiting asks nothing");
});

test("not allowed to notify: nothing asked, nothing waiting", async () => {
  const t = ways({ allowed: false });
  const p = new PushSubscriber(t.w);
  await p.subscribe();
  t.online();
  assert.equal(p.waiting, false);
  assert.equal(t.keys(), 0);
});
