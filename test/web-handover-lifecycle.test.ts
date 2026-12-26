import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

class MemoryStorage {
  #m = new Map<string, string>();
  onSet: ((k: string, v: string) => void) | undefined = undefined;
  getItem(k: string) { return this.#m.has(k) ? this.#m.get(k)! : null; }
  setItem(k: string, v: string) {
    this.#m.set(k, String(v));
    this.onSet?.(k, String(v));
  }
  removeItem(k: string) { this.#m.delete(k); }
  clear() { this.#m.clear(); }
}

function withStorage(t: TestContext) {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  for (const [key, value] of Object.entries({ localStorage: local, sessionStorage: session })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return { local, session };
}

const { Handover, HANDOVER } = await import("../web/src/app/handover.ts");
const { handedOn } = await import("../web/src/login/handed.ts");

const lin = { sub: "s1", email: "lin@example.com", name: "Lin", picture: "", access: "a1", refresh: "r1", accessExpires: 1 };
const alice = { sub: "s2", email: "alice@example.com", name: "Alice", picture: "", access: "a2", refresh: "r2", accessExpires: 2 };

test("start settles cleanly and clears internal state when post throws synchronously", async (t) => {
  const { local } = withStorage(t);
  local.setItem("stillfail.signedIn", JSON.stringify([lin]));
  const h = new Handover();

  await h.start(() => { throw new Error("DataCloneError"); });
  assert.deepEqual(handedOn(), [lin], "failed post must leave accounts in storage");

  const rejoined: unknown[] = [];
  h.rejoin((m) => rejoined.push(m));
  assert.deepEqual(rejoined, [], "failed start must not leave a stale pending handover for rejoin");

  h.answered(false);
  assert.deepEqual(handedOn(), [lin], "late answered() after failed start must not wipe stored accounts");
});

test("rejoin settles the pending handover and preserves accounts when post throws synchronously", async (t) => {
  const { local } = withStorage(t);
  local.setItem("stillfail.signedIn", JSON.stringify([lin]));
  const h = new Handover();

  let settled = false;
  const wait = h.start(() => undefined).then(() => { settled = true; });
  h.rejoin(() => { throw new Error("worker terminated"); });
  await wait;
  assert.equal(settled, true);
  assert.deepEqual(handedOn(), [lin], "failed rejoin must keep accounts in storage");

  const after: unknown[] = [];
  h.rejoin((m) => after.push(m));
  assert.deepEqual(after, []);
  h.answered(false);
  assert.deepEqual(handedOn(), [lin]);
});

test("mutating the posted accounts array does not corrupt rejoin or kept cleanup", async (t) => {
  const { local } = withStorage(t);
  local.setItem("stillfail.signedIn", JSON.stringify([lin]));
  const h = new Handover();

  const wait = h.start((message) => {
    const m = message as { params: { accounts: unknown[] } };
    m.params.accounts.length = 0;
  });

  const rejoined: unknown[] = [];
  h.rejoin((message) => {
    const m = message as { id: number; call: string; params: { accounts: unknown[] } };
    rejoined.push({ id: m.id, call: m.call, accounts: [...m.params.accounts] });
    m.params.accounts.pop();
  });
  assert.deepEqual(rejoined, [{ id: HANDOVER, call: "migrate", accounts: [lin] }]);

  h.answered(false);
  await wait;
  assert.deepEqual(handedOn(), []);
});

test("answered settles its own handover before clearing storage so re-entrant start is preserved", async (t) => {
  const { local } = withStorage(t);
  local.setItem("stillfail.signedIn", JSON.stringify([lin]));
  const h = new Handover();

  const wait1 = h.start(() => undefined);
  local.setItem("stillfail.signedIn", JSON.stringify([lin, alice]));

  let wait2Done = false;
  const hooks: { wait2?: Promise<void> } = {};
  const secondPosted: unknown[] = [];
  local.onSet = () => {
    local.onSet = undefined;
    hooks.wait2 = h.start((m) => secondPosted.push(m)).then(() => { wait2Done = true; });
  };

  h.answered(false);
  await wait1;
  assert.deepEqual(secondPosted, [{ id: HANDOVER, call: "migrate", params: { accounts: [alice] } }]);
  await Promise.resolve();
  assert.equal(wait2Done, false, "outer answered() must not prematurely end a re-entrant start()");

  const rejoined: unknown[] = [];
  h.rejoin((m) => rejoined.push(m));
  assert.deepEqual(rejoined, [{ id: HANDOVER, call: "migrate", params: { accounts: [alice] } }]);

  h.answered(false);
  await hooks.wait2;
  assert.equal(wait2Done, true);
  assert.deepEqual(handedOn(), []);
});
