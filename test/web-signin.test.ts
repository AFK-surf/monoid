import assert from "node:assert/strict";
import test from "node:test";
import { PENDING } from "../web/src/app/referral.ts";
import { ASKED, asked, takeToMonoid } from "../web/src/login/newcomers.ts";
import { signInFrom } from "../web/src/login/return-to.ts";
import { newcomersGoTo } from "../client/i18n/newcomers.ts";
import { markSelectAccount, willSelectAccount } from "../web/src/login/select-account.ts";
import { complete, SignInError } from "../web/src/login/signin.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

test("web/src/login/signin.ts keeps PENDING across transient fetch failure so reload retry succeeds, then consumes it", async () => {
  const prevSession = (globalThis as Record<string, unknown>).sessionStorage;
  const prevLocal = (globalThis as Record<string, unknown>).localStorage;
  const prevFetch = globalThis.fetch;
  const session = new MemoryStorage();
  const local = new MemoryStorage();
  (globalThis as Record<string, unknown>).sessionStorage = session;
  (globalThis as Record<string, unknown>).localStorage = local;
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
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        access_token: "acc-1",
        refresh_token: "ref-1",
        subject: "sub-1",
        email: "lin@example.com",
        name: "Lin",
        expires_at: 9999999999,
      }),
    })) as unknown as typeof fetch;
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
    if (prevSession === undefined) delete (globalThis as Record<string, unknown>).sessionStorage;
    else (globalThis as Record<string, unknown>).sessionStorage = prevSession;
    if (prevLocal === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = prevLocal;
    globalThis.fetch = prevFetch;
  }
});

test("still.fail's sign-in page asks someone new whether they go to monoid, once; monoid's and a self-hosted cloud's never", async () => {
  assert.equal(newcomersGoTo("https://app.still.fail"), "https://app.monoid.build");
  assert.equal(newcomersGoTo("https://app.youdid.wtf"), "https://app.monoid.zone");
  for (const origin of ["https://app.monoid.build", "https://admin.still.fail", "https://cloud.example.test", "http://127.0.0.1:8787"]) assert.equal(newcomersGoTo(origin), null, origin);

  const g = globalThis as Record<string, unknown>;
  const prev = g.sessionStorage;
  g.sessionStorage = new MemoryStorage();
  try {
    assert.equal(willSelectAccount(""), false);
    assert.equal(willSelectAccount("?prompt=select_account"), true);
    markSelectAccount();
    assert.equal(willSelectAccount(""), true, "signed out here, or adding an account: not new");
    assert.equal(willSelectAccount(""), true, "asked without taking the mark, which the sign-in takes");
  } finally {
    g.sessionStorage = prev;
  }
});

test("on to monoid goes the same page, with the referral code this browser keeps as the person goes, once", () => {
  const still = "https://app.still.fail", monoid = "https://app.monoid.build";
  const local = new MemoryStorage();
  const keep = (code: string) => local.setItem(PENDING, JSON.stringify({ code, at: 1000 }));
  assert.equal(takeToMonoid(monoid, "/invite#token", local, 1000), `${monoid}/invite#token`);
  assert.equal(takeToMonoid(monoid, "/", null, 1000), `${monoid}/`, "storage refused");
  keep("ABCDEFGH");
  keep("JKLMNPQR"); // (another tab's, come since)
  assert.equal(takeToMonoid(monoid, "/invite?a=1#token", local, 2000), `${monoid}/invite?a=1&ref=JKLMNPQR#token`);
  assert.equal(local.getItem(PENDING), null, "claimed there alone");
  assert.equal(takeToMonoid(monoid, "/", local, 2000), `${monoid}/`, "gone already, from another tab");
  const at = { pathname: "/invite", search: "?stay=1", hash: "#t" };
  assert.equal(asked(new URL(signInFrom(at), still).search), false, "the page's own query is not the sign-in page's");
  assert.equal(asked(new URL(signInFrom(at) + ASKED, still).search), true);
});
