import assert from "node:assert/strict";
import test from "node:test";

class Storage {
  #m = new Map<string, string>();
  getItem(k: string) { return this.#m.has(k) ? this.#m.get(k)! : null; }
  setItem(k: string, v: string) { this.#m.set(k, String(v)); }
  removeItem(k: string) { this.#m.delete(k); }
}
(globalThis as unknown as { localStorage?: Storage }).localStorage = new Storage();
const { Handover, HANDOVER } = await import("../web/src/mbui/handover.ts");
const { handedOn } = await import("../web/src/login/handed.ts");

const lin = { sub: "s1", email: "lin@example.com", name: "Lin", picture: "", access: "a1", refresh: "r1", accessExpires: 1 };
const alice = { sub: "s2", email: "alice@example.com", name: "Alice", picture: "", access: "a2", refresh: "r2", accessExpires: 2 };
const put = (list: unknown[]) => localStorage.setItem("stillfail.signedIn", JSON.stringify(list));

test("the accounts stay until the core answers it kept them", async () => {
  put([lin]);
  const h = new Handover();
  const posted: unknown[] = [];
  let done = false;
  const wait = h.start((m) => posted.push(m)).then(() => { done = true; });
  assert.deepEqual(posted, [{ id: HANDOVER, call: "migrate", params: { accounts: [lin] } }]);
  await Promise.resolve();
  assert.equal(done, false);
  assert.deepEqual(handedOn(), [lin]);
  h.answered(false);
  await wait;
  assert.deepEqual(handedOn(), []);
});

test("a worker that fails first ends the wait and leaves the accounts for the next, which hands them again", async () => {
  put([lin]);
  const h = new Handover();
  const first: unknown[] = [];
  const wait = h.start((m) => first.push(m));
  h.gone();
  await wait;
  assert.deepEqual(handedOn(), [lin]);
  const again: unknown[] = [];
  const next = h.start((m) => again.push(m));
  assert.equal(again.length, 1);
  h.answered(true);
  await next;
  assert.deepEqual(handedOn(), [lin], "an error keeps them");
  const last = h.start(() => undefined);
  h.answered(false);
  await last;
  assert.deepEqual(handedOn(), []);
});

test("an account signed in while the core took the others stays for the next", async () => {
  put([lin]);
  const h = new Handover();
  const wait = h.start(() => undefined);
  put([{ ...lin, refresh: "r1b" }, alice]);
  h.answered(false);
  await wait;
  assert.deepEqual(handedOn(), [{ ...lin, refresh: "r1b" }, alice]);
  put([]);
});

test("nothing handed: no call, no wait", async () => {
  localStorage.removeItem("stillfail.signedIn");
  const posted: unknown[] = [];
  await new Handover().start((m) => posted.push(m));
  assert.equal(posted.length, 0);
});
