// Unit tests for handover storage resilience and OIDC prompt parsing (web/src/login/handed.ts, select-account.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { hand, handedOn, kept, type Handed } from "../web/src/login/handed.ts";
import { asksSelectAccount, takeSelectAccount } from "../web/src/login/select-account.ts";

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
}

function withStorage(local: unknown, session: unknown, run: () => void): void {
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  if (local === undefined) delete (globalThis as Record<string, unknown>).localStorage;
  else Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true, writable: true });
  if (session === undefined) delete (globalThis as Record<string, unknown>).sessionStorage;
  else Object.defineProperty(globalThis, "sessionStorage", { value: session, configurable: true, writable: true });
  try {
    run();
  } finally {
    if (prevLocal) Object.defineProperty(globalThis, "localStorage", prevLocal);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevSession) Object.defineProperty(globalThis, "sessionStorage", prevSession);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
  }
}

function makeAccount(overrides: Partial<Handed> = {}): Handed {
  return {
    sub: "u1",
    email: "u1@example.test",
    name: "User One",
    picture: "",
    access: "acc-1",
    refresh: "ref-1",
    accessExpires: 1000,
    ...overrides,
  };
}

test("handed storage ignores malformed null or non-object array entries across hand, handedOn, and kept", () => {
  const local = new MemStorage();
  const session = new MemStorage();
  const valid = makeAccount({ sub: "u1", refresh: "ref-1", accessExpires: 1000 });
  const fresh = makeAccount({ sub: "u2", email: "u2@example.test", refresh: "ref-2", accessExpires: 2000 });

  local.setItem("stillfail.signedIn", JSON.stringify([null, "corrupt", { sub: "" }, { sub: "bad", accessExpires: "nope" }, valid]));
  session.setItem("stillfail.signedIn", JSON.stringify([null, 42]));

  withStorage(local, session, () => {
    assert.deepEqual(handedOn(), [valid]);
    assert.equal(hand(fresh), true, "corrupt elements must not block saving a new handover entry");
    assert.deepEqual(handedOn(), [valid, fresh]);
    kept([valid]);
    assert.deepEqual(handedOn(), [fresh]);
  });
});

test("handedOn keeps the newer sessionStorage record when localStorage holds an older one for the same sub", () => {
  const local = new MemStorage();
  const session = new MemStorage();
  const older = makeAccount({ sub: "u1", access: "old-a", refresh: "old-r", accessExpires: 1000 });
  const newer = makeAccount({ sub: "u1", access: "new-a", refresh: "new-r", accessExpires: 2000 });
  const other = makeAccount({ sub: "u2", email: "u2@example.test", accessExpires: 1500 });

  local.setItem("stillfail.signedIn", JSON.stringify([older]));
  session.setItem("stillfail.signedIn", JSON.stringify([newer, other]));

  withStorage(local, session, () => {
    const merged = handedOn();
    assert.deepEqual(merged, [newer, other]);
    kept([newer]);
    // Consuming the newer sessionStorage record must also clear the superseded older localStorage record.
    assert.deepEqual(handedOn(), [other]);
  });
});

test("hand clears stale sessionStorage fallback for the same sub after localStorage write succeeds", () => {
  const local = new MemStorage();
  const session = new MemStorage();
  const fallbackOld = makeAccount({ sub: "u1", refresh: "old-r", accessExpires: 1000 });
  const otherSub = makeAccount({ sub: "u2", email: "u2@example.test", refresh: "other-r", accessExpires: 1200 });
  const freshLocal = makeAccount({ sub: "u1", refresh: "new-r", accessExpires: 2000 });

  session.setItem("stillfail.signedIn", JSON.stringify([fallbackOld, otherSub]));

  withStorage(local, session, () => {
    assert.equal(hand(freshLocal), true);
    kept([freshLocal]);
    // After consuming freshLocal, the old sessionStorage fallback for u1 must not resurface.
    assert.deepEqual(handedOn(), [otherSub]);
  });
});

test("takeSelectAccount still returns true when getItem saw 1 but removeItem throws", () => {
  const flakySession = {
    getItem: (k: string) => (k === "stillfail.selectAccount" ? "1" : null),
    setItem: () => undefined,
    removeItem: () => { throw new Error("SecurityError: read-only storage"); },
  };

  withStorage(undefined, flakySession, () => {
    assert.equal(takeSelectAccount(), true);
  });
});

test("asksSelectAccount handles space-delimited OIDC prompt lists and repeated prompt params", () => {
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?prompt=login+select_account"), true);
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?prompt=select_account%20consent"), true);
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?prompt=consent&prompt=select_account"), true);
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?prompt=preselect_account"), false);
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?prompt=consent"), false);
});
