import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hand, handedOn, kept, type Handed } from "../web/src/login/handed.ts";
import { begin, complete, password, PENDING_TTL_MS, pendingReturn, SignInError } from "../web/src/login/signin.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

class ThrowingStorage {
  private err: () => Error;
  constructor(err: () => Error) { this.err = err; }
  getItem(): string | null { throw this.err(); }
  setItem(): void { throw this.err(); }
  removeItem(): void { throw this.err(); }
}

function mockBrowser(opts: {
  session?: unknown;
  local?: unknown;
  throwingLocalGetter?: boolean;
  throwingSessionGetter?: boolean;
  origin?: string;
  search?: string;
  fetch?: typeof globalThis.fetch;
}) {
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const prevFetch = globalThis.fetch;
  const assigned: string[] = [];

  if (opts.throwingSessionGetter) {
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() { throw new DOMException("sessionStorage denied", "SecurityError"); },
    });
  } else {
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      writable: true,
      value: opts.session,
    });
  }

  if (opts.throwingLocalGetter) {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new DOMException("localStorage denied", "SecurityError"); },
    });
  } else {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: opts.local,
    });
  }

  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      origin: opts.origin ?? "https://app.example.test",
      search: opts.search ?? "",
      assign(url: string) { assigned.push(url); },
    },
  });

  if (opts.fetch) globalThis.fetch = opts.fetch;

  return {
    assigned,
    restore() {
      if (prevSession) Object.defineProperty(globalThis, "sessionStorage", prevSession);
      else delete (globalThis as Record<string, unknown>).sessionStorage;
      if (prevLocal) Object.defineProperty(globalThis, "localStorage", prevLocal);
      else delete (globalThis as Record<string, unknown>).localStorage;
      if (prevLocation) Object.defineProperty(globalThis, "location", prevLocation);
      else delete (globalThis as Record<string, unknown>).location;
      globalThis.fetch = prevFetch;
    },
  };
}

const okTokenFetch = (capture?: (body: Record<string, unknown>) => void) => (async (_url: unknown, init?: RequestInit) => {
  if (capture && typeof init?.body === "string") capture(JSON.parse(init.body) as Record<string, unknown>);
  return {
    ok: true,
    status: 200,
    json: async () => ({
      access_token: "acc-1",
      refresh_token: "ref-1",
      subject: "sub-1",
      email: "lin@example.com",
      name: "Lin",
      expires_at: 9999999999,
    }),
  };
}) as unknown as typeof fetch;

test("web/src/login/signin.ts keeps PENDING across transient fetch failure so reload retry succeeds, then consumes it", async () => {
  const session = new MemoryStorage();
  const local = new MemoryStorage();
  const env = mockBrowser({ session, local });
  try {
    session.setItem("stillfail.login", JSON.stringify({
      verifier: "ver-123",
      state: "st-abc",
      returnTo: "/o/ws1/st1/s1",
      redirectUri: "https://app.example.test/auth/callback",
    }));

    // Simulate reload/abort while /v1/auth/token fetch is in flight: fetch rejects before a response arrives.
    globalThis.fetch = (async () => { throw new Error("network aborted on reload"); }) as unknown as typeof fetch;
    await assert.rejects(() => complete("?code=c1&state=st-abc"), /network aborted/);
    assert.ok(session.getItem("stillfail.login") !== null, "PENDING must stay intact when token fetch never responded");

    // Reload retries the same /auth/callback?code=...&state=... and succeeds without stateMismatch.
    globalThis.fetch = okTokenFetch();
    const dest = await complete("?code=c1&state=st-abc");
    assert.equal(dest, "/o/ws1/st1/s1");
    assert.equal(session.getItem("stillfail.login"), null, "PENDING must be cleared once /v1/auth/token responds");

    // State mismatch or error consumes PENDING immediately.
    session.setItem("stillfail.login", JSON.stringify({
      verifier: "v2", state: "st-2", returnTo: "/", redirectUri: "https://app.example.test/auth/callback",
    }));
    await assert.rejects(
      () => complete("?code=c2&state=wrong"),
      (err: unknown) => err instanceof SignInError && err.key === "stateMismatch",
    );
    assert.equal(session.getItem("stillfail.login"), null, "PENDING must be cleared on stateMismatch");

    session.setItem("stillfail.login", JSON.stringify({
      verifier: "v3", state: "st-3", returnTo: "/", redirectUri: "https://app.example.test/auth/callback",
    }));
    await assert.rejects(
      () => complete("?error=login_cancelled"),
      (err: unknown) => err instanceof SignInError && err.key === "cancelled",
    );
    assert.equal(session.getItem("stillfail.login"), null, "PENDING must be cleared on OAuth error");
  } finally {
    env.restore();
  }
});

test("a sign-in refused for the account's devices says so; any other refusal is an expired sign-in", async () => {
  const session = new MemoryStorage();
  const env = mockBrowser({ session, local: new MemoryStorage() });
  try {
    for (const [status, error, key] of [[429, "too_many_sessions", "tooManySessions"], [429, "rate_limited", "expired"], [401, "invalid_grant", "expired"]] as const) {
      session.setItem("stillfail.login", JSON.stringify({ verifier: "v", state: "st", returnTo: "/", redirectUri: "https://app.example.test/auth/callback" }));
      globalThis.fetch = (async () => Response.json({ error }, { status })) as unknown as typeof fetch;
      await assert.rejects(() => complete("?code=c&state=st"), (err: unknown) => err instanceof SignInError && err.key === key, error);
    }
  } finally {
    env.restore();
  }
});

test("recovers PKCE state from localStorage after iOS PWA sessionStorage reset and clears it on single-use consume", async () => {
  const session = new MemoryStorage();
  const local = new MemoryStorage();
  const posted: Record<string, unknown>[] = [];
  const env = mockBrowser({ session, local, fetch: okTokenFetch((b) => posted.push(b)) });
  try {
    await begin("/o/ws1/st1/s1", "iPhone Web");
    assert.equal(env.assigned.length, 1);
    const startParams = new URLSearchParams(env.assigned[0]!.split("?")[1]);
    const state = startParams.get("state")!;
    assert.ok(state.length > 0);
    assert.ok(session.getItem("stillfail.login") !== null);
    assert.ok(local.getItem("stillfail.login") !== null);

    // Simulate iOS standalone PWA returning in a fresh WebView where sessionStorage is empty.
    session.removeItem("stillfail.login");
    // Also seed a different record in localStorage via a fresh state to ensure localStorage (not memoryPending) is verified.
    const saved = JSON.parse(local.getItem("stillfail.login")!) as { verifier: string; state: string; returnTo: string; redirectUri: string; createdAt: number };
    const freshContextState = "ios-cross-context-state";
    local.setItem("stillfail.login", JSON.stringify({ ...saved, state: freshContextState, verifier: "ios-verifier-99" }));

    assert.equal(pendingReturn(), "/o/ws1/st1/s1");
    const dest = await complete(`?code=auth-code&state=${freshContextState}`);
    assert.equal(dest, "/o/ws1/st1/s1");
    assert.deepEqual(posted, [{
      code: "auth-code",
      code_verifier: "ios-verifier-99",
      redirect_uri: "https://app.example.test/auth/callback",
    }]);
    assert.equal(local.getItem("stillfail.login"), null, "localStorage PKCE record must be cleared after consume");
    assert.equal(session.getItem("stillfail.login"), null);
    assert.equal(handedOn()?.[0]?.sub, "sub-1");

    // Replaying the same callback fails with stateMismatch because the transaction was consumed.
    await assert.rejects(
      () => complete(`?code=auth-code&state=${freshContextState}`),
      (err: unknown) => err instanceof SignInError && err.key === "stateMismatch",
    );
  } finally {
    env.restore();
  }
});

test("multi-tab sign-in preserves another tab's newer localStorage PKCE entry when completing from sessionStorage", async () => {
  const session = new MemoryStorage();
  const local = new MemoryStorage();
  const env = mockBrowser({ session, local, fetch: okTokenFetch() });
  try {
    session.setItem("stillfail.login", JSON.stringify({
      verifier: "ver-a", state: "state-a", returnTo: "/tab-a", redirectUri: "https://app.example.test/auth/callback", createdAt: Date.now(),
    }));
    const tabB = JSON.stringify({
      verifier: "ver-b", state: "state-b", returnTo: "/tab-b", redirectUri: "https://app.example.test/auth/callback", createdAt: Date.now(),
    });
    local.setItem("stillfail.login", tabB);

    const dest = await complete("?code=c-a&state=state-a");
    assert.equal(dest, "/tab-a");
    assert.equal(session.getItem("stillfail.login"), null);
    assert.equal(local.getItem("stillfail.login"), tabB, "other tab's active localStorage PKCE entry must remain intact");
  } finally {
    env.restore();
  }
});

test("expires stale PKCE records after PENDING_TTL_MS and cleans them up on read and callback", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const session = new MemoryStorage();
  const local = new MemoryStorage();
  const env = mockBrowser({ session, local, fetch: okTokenFetch() });
  try {
    await begin("/invite#tok", "Safari");
    const state = new URLSearchParams(env.assigned[0]!.split("?")[1]).get("state")!;
    t.mock.timers.tick(PENDING_TTL_MS + 1);

    assert.equal(pendingReturn(), "/");
    assert.equal(session.getItem("stillfail.login"), null, "expired sessionStorage record must be cleared");
    assert.equal(local.getItem("stillfail.login"), null, "expired localStorage record must be cleared");

    // Also test direct expiry detection during complete() before pendingReturn() ran.
    local.setItem("stillfail.login", JSON.stringify({
      verifier: "v-old", state, returnTo: "/invite#tok", redirectUri: "https://app.example.test/auth/callback", createdAt: Date.now() - PENDING_TTL_MS - 1,
    }));
    await assert.rejects(
      () => complete(`?code=c1&state=${state}`),
      (err: unknown) => err instanceof SignInError && err.key === "expired",
    );
    assert.equal(local.getItem("stillfail.login"), null, "expired localStorage record must be deleted on callback");
  } finally {
    env.restore();
  }
});

test("guards throwing localStorage and falls back to sessionStorage for PKCE and account handover", async () => {
  const session = new MemoryStorage();
  const throwingLocal = new ThrowingStorage(() => new DOMException("blocked", "SecurityError"));
  const env = mockBrowser({ session, local: throwingLocal, fetch: okTokenFetch() });
  try {
    await begin("/w/team", "Firefox");
    const state = new URLSearchParams(env.assigned[0]!.split("?")[1]).get("state")!;
    assert.equal(pendingReturn(), "/w/team");

    const dest = await complete(`?code=c1&state=${state}`);
    assert.equal(dest, "/w/team");
    assert.equal(session.getItem("stillfail.login"), null);
    const list = handedOn();
    assert.equal(list?.length, 1);
    assert.equal(list![0]!.sub, "sub-1");

    kept(list!);
    assert.equal(handedOn(), null, "after clearing session fallback while localStorage is blocked, handedOn fails open with null");
  } finally {
    env.restore();
  }
});

test("guards throwing sessionStorage and throwing localStorage getters without unhandled storage errors", async () => {
  const local = new MemoryStorage();
  const throwingSession = new ThrowingStorage(() => new DOMException("quota exceeded", "QuotaExceededError"));
  const env1 = mockBrowser({ session: throwingSession, local, fetch: okTokenFetch() });
  try {
    await begin("/w/desk", "Safari");
    const state = new URLSearchParams(env1.assigned[0]!.split("?")[1]).get("state")!;
    assert.equal(pendingReturn(), "/w/desk");
    assert.equal(await complete(`?code=c2&state=${state}`), "/w/desk");
    assert.equal(local.getItem("stillfail.login"), null);
  } finally {
    env1.restore();
  }

  // Both storages throw (even on global property getter access).
  const env2 = mockBrowser({ throwingLocalGetter: true, throwingSessionGetter: true, fetch: okTokenFetch() });
  try {
    await begin("/w/private", "Private");
    const state = new URLSearchParams(env2.assigned[0]!.split("?")[1]).get("state")!;
    assert.equal(pendingReturn(), "/w/private");

    const account: Handed = { sub: "s1", email: "a@b.c", name: "A", picture: "", access: "a", refresh: "r", accessExpires: 1 };
    assert.equal(hand(account), false);
    assert.equal(handedOn(), null);
    assert.doesNotThrow(() => kept([account]));

    await assert.rejects(
      () => complete(`?code=c3&state=${state}`),
      (err: unknown) => err instanceof SignInError && err.key === "failed",
    );
    // Memory pending was cleared on consume; replay produces stateMismatch.
    await assert.rejects(
      () => complete(`?code=c3&state=${state}`),
      (err: unknown) => err instanceof SignInError && err.key === "stateMismatch",
    );

    await assert.rejects(
      () => password("a@b.c", "pw", "Private"),
      (err: unknown) => err instanceof SignInError && err.key === "failed",
    );
  } finally {
    env2.restore();
  }
});

test("Login.tsx Callback retry action handles start() rejections instead of leaving void start()", () => {
  const loginSource = readFileSync(new URL("../web/src/login/Login.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(loginSource, /void\s+start\(/, "Callback retry must catch start(to) rejections");
  assert.match(loginSource, /start\(to\)\.catch\(/);
});
