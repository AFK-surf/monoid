// A member's credential names the account as it is now (api.ts `/credential`): a station goes by its email for as long
// as it lasts, thirty days, while the access token it is asked with says the email of its own signing, minutes ago.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeJwt } from "jose";
import type { Tokens } from "../src/auth.ts";
import { ulid } from "ulid";
import { harness } from "./harness.ts";

type Cloud = Awaited<ReturnType<typeof harness>>;
async function signIn(h: Cloud, sub: string, claims: Record<string, unknown>): Promise<Tokens> {
  const flow = await h.begin(sub);
  Object.assign(h.codes.get(flow.googleCode)!, { claims });
  const answer = await h.exchange(flow, (await h.complete(flow)).code);
  assert.equal(answer.status, 200);
  return (await answer.json()) as Tokens;
}

test("a credential asked with an access token from before the email changed names the email of now", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const first = await signIn(h, "lin", { email: "lin@example.test", name: "Lin" });
  const ws = ((await (await h.as(first)("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  const asked = async (tokens: Tokens) => {
    const answer = await h.as(tokens)("POST", `/v1/workspaces/${ws}/credential`, { device: "ab".repeat(32), kind: "app" });
    assert.equal(answer.status, 200);
    const claims = decodeJwt(((await answer.json()) as { credential: string }).credential);
    return { email: claims.email, name: claims.name, days: (claims.exp! - claims.iat!) / 86400 };
  };
  assert.deepEqual(await asked(first), { email: "lin@example.test", name: "Lin", days: 30 });

  // The same account signs in on another device, its email another there.
  const second = await signIn(h, "lin", { email: "lin.new@example.test", name: "Lin New" });
  assert.equal(second.subject, first.subject);
  assert.equal(decodeJwt(first.access_token).email, "lin@example.test", "the first device's token is from before");
  const me = (await (await h.as(first)("GET", "/v1/me")).json()) as { user: { email: string } };
  assert.equal(me.user.email, "lin.new@example.test", "/v1/me tells the first device the new email, its token the old");
  assert.deepEqual(await asked(second), { email: "lin.new@example.test", name: "Lin New", days: 30 });
  const refreshed = await h.fetch("/v1/auth/refresh", { method: "POST", headers: { authorization: `Bearer ${first.refresh_token}`, "content-type": "application/json" }, body: JSON.stringify({ request_id: ulid() }) });
  assert.equal(refreshed.status, 200);
  assert.equal((await asked((await refreshed.json()) as Tokens)).email, "lin.new@example.test", "a refreshed token");

  assert.deepEqual(await asked(first), { email: "lin.new@example.test", name: "Lin New", days: 30 }, "the token from before");
});

test("an account whose email did not change is named as its access token names it, claim for claim", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const tokens = await signIn(h, "Lin", { email: "Lin@Example.test", name: "Lin \u6797" });
  const ws = ((await (await h.as(tokens)("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  const device = "ab".repeat(32);
  const answer = await h.as(tokens)("POST", `/v1/workspaces/${ws}/credential`, { device, kind: "app" });
  assert.equal(answer.status, 200);
  const said = (await answer.json()) as { credential: string; expires_at: number; issued_at: number };
  const token = decodeJwt(tokens.access_token);
  assert.deepEqual([token.email, token.name], ["Lin@Example.test", "Lin \u6797"]);
  assert.deepEqual(decodeJwt(said.credential), {
    iss: "stillfail-cloud", sub: token.sub, email: token.email, name: token.name, ws, role: "owner", device, sid: token.sid, iat: said.issued_at, exp: said.expires_at,
  });
  assert.deepEqual(Object.keys(said).filter((k) => ["account", "email", "name", "role"].includes(k)), [], "the answer says no more than before");
});

test("an account taken out of the workspace gets no credential, its email changed or not", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const owner = await signIn(h, "owner", { email: "owner@example.test", name: "Owner" });
  const old = await signIn(h, "lin", { email: "lin@example.test", name: "Lin" });
  const ws = ((await (await h.as(owner)("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  const invite = (await (await h.as(owner)("POST", `/v1/workspaces/${ws}/invitations`, { role: "member", email: "lin@example.test" })).json()) as { token: string };
  assert.equal((await h.as(old)("POST", "/v1/invitations/accept", { token: invite.token })).status, 200);
  const ask = async (tokens: Tokens) => (await h.as(tokens)("POST", `/v1/workspaces/${ws}/credential`, { device: "cd".repeat(32), kind: "app" })).status;
  assert.equal(await ask(old), 200);
  assert.equal((await h.as(owner)("DELETE", `/v1/workspaces/${ws}/members/${old.subject}`)).status, 200);
  assert.equal(await ask(old), 404);
  const now = await signIn(h, "lin", { email: "lin.new@example.test", name: "Lin New" });
  assert.deepEqual([await ask(old), await ask(now)], [404, 404], "the email's change lets nobody back in");
});
