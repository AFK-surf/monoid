import assert from "node:assert/strict";
import test from "node:test";
import { ulid } from "ulid";
import type { Tokens } from "../src/auth.ts";
import { harness } from "./harness.ts";

const REVIEW = JSON.stringify([{ email: "Review@Example.test", password: "correct horse battery", name: "App Review" }]);
const json = { "content-type": "application/json" };

test("a review account signs in with its password and gets a session like any other", async () => {
  const h = await harness({ reviewAccounts: REVIEW });
  try {
    // From one address each (the login rate limit is per address).
    let address = 0;
    const signIn = (email: string, password: string) =>
      h.fetch("/v1/auth/password", { method: "POST", headers: { ...json, "cf-connecting-ip": `10.0.0.${++address}` }, body: JSON.stringify({ email, password, name: "iPhone" }) });
    assert.equal((await signIn("review@example.test", "correct horse batter")).status, 401, "a wrong password");
    assert.equal((await signIn("someone@example.test", "correct horse battery")).status, 401, "an email not set up");
    const answer = await signIn(" review@EXAMPLE.test ", "correct horse battery");
    assert.equal(answer.status, 200);
    const tokens = (await answer.json()) as Tokens;
    assert.equal(await h.signInProof(tokens.subject), undefined);
    assert.equal(tokens.email, "review@example.test");
    assert.equal(tokens.name, "App Review");
    assert.match(tokens.subject, /^pw-[A-Za-z0-9_-]{32}$/);
    const again = (await (await signIn("review@example.test", "correct horse battery")).json()) as Tokens;
    assert.equal(again.subject, tokens.subject, "the same account each time");
    const sessions = await h.fetch("/v1/auth/sessions", { headers: { authorization: "Bearer " + tokens.access_token } });
    assert.equal(((await sessions.json()) as { sessions: unknown[] }).sessions.length, 2);
    const refreshed = await h.fetch("/v1/auth/refresh", { method: "POST", headers: { ...json, authorization: "Bearer " + tokens.refresh_token }, body: JSON.stringify({ request_id: ulid() }) });
    assert.equal(refreshed.status, 200);
    // Shared by everyone who reviews: past the account's 16 sessions, the oldest ends instead of the sign-in failing.
    for (let i = 0; i < 16; i++) assert.equal((await signIn("review@example.test", "correct horse battery")).status, 200);
    assert.equal((await h.fetch("/v1/auth/session", { headers: { authorization: "Bearer " + tokens.access_token } })).status, 401, "the first session ended");
  } finally {
    await h.close();
  }
});

test("a person's sign-in past the account's 16 sessions says so, and goes through once one is removed", async () => {
  const h = await harness();
  try {
    const first = await h.login("alice");
    // (made on the account itself: signing in has a limit of its own by address)
    const account = await h.object("ACCOUNTS", first.subject);
    const identity = { sub: first.subject, email: first.email, name: first.name, picture: "" };
    for (let i = 1; i < 16; i++) assert.equal((await account.create(identity, ulid(), "iPhone")).status, 200);
    const signIn = async () => {
      const flow = await h.begin("alice");
      return h.exchange(flow, (await h.complete(flow)).code);
    };
    const refused = await signIn();
    assert.deepEqual([refused.status, await refused.json()], [429, { error: "too_many_sessions" }]);
    assert.equal(refused.headers.get("retry-after"), null, "waiting makes no room");
    assert.equal((await h.as(first)("GET", "/v1/auth/sessions")).status, 200, "no device is signed out for it");
    assert.equal((await h.as(first)("DELETE", `/v1/auth/sessions/${first.session_id}`)).status, 200);
    assert.equal((await signIn()).status, 200);
  } finally {
    await h.close();
  }
});

test("without review accounts nobody signs in with a password", async () => {
  const h = await harness();
  try {
    const answer = await h.fetch("/v1/auth/password", { method: "POST", headers: json, body: JSON.stringify({ email: "review@example.test", password: "correct horse battery" }) });
    assert.equal(answer.status, 401);
    assert.equal((await h.fetch("/v1/auth/password", { method: "POST", headers: json, body: "{}" })).status, 400);
  } finally {
    await h.close();
  }
});
