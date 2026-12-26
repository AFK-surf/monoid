import assert from "node:assert/strict";
import { test } from "node:test";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import { enroll, json, later, stationKey, type Harness } from "./fixture.ts";
import { harness } from "./harness.ts";

async function emailLogin(h: Harness, ip: string, email: string): Promise<Tokens> {
  const verifier = randomSecret();
  const state = randomSecret();
  const callback = "http://127.0.0.1:32145/oauth/callback";
  const query = new URLSearchParams({
    state,
    redirect_uri: callback,
    code_challenge: await digest(verifier),
    code_challenge_method: "S256",
    name: "Laptop",
  });
  const start = await h.fetch("/v1/auth/google/start?" + query, {
    redirect: "manual",
    headers: { "cf-connecting-ip": ip },
  });
  assert.equal(start.status, 200);
  const page = await start.text();
  const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(page)![1]!;
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;
  const post = (fields: Record<string, string>) =>
    h.fetch(`/v1/auth/login/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: h.origin,
        cookie,
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ csrf, ...fields }).toString(),
    });
  assert.equal((await post({ via: "email", email })).status, 200);
  const mail = h.mails.filter((m) => m.to === email.toLowerCase()).at(-1);
  assert.ok(mail, `expected login code mail for ${email}`);
  const match = /\b(\d{3}) (\d{3})\b/.exec(mail.text);
  assert.ok(match, `expected 6-digit code in ${mail.text}`);
  const finished = await post({ via: "code", code: match[1]! + match[2]! });
  assert.equal(finished.status, 302);
  const code = new URL(finished.headers.get("location")!).searchParams.get("code");
  const tokenRes = await h.fetch("/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: callback }),
  });
  assert.equal(tokenRes.status, 200);
  return (await tokenRes.json()) as Tokens;
}

test("POST /v1/invitations/preview falls back to inviter email when email-OTP user has empty display name", async (t) => {
  const h = await harness({ mail: true });
  t.after(() => h.close());

  const inviterTokens = await emailLogin(h, "198.51.100.10", "nameless@example.test");
  const inviter = h.as(inviterTokens);
  const bob = h.as(await h.login("bob"));

  const ws = await json(inviter("POST", "/v1/workspaces", { name: "Team" }));
  const inv = await json(inviter("POST", `/v1/workspaces/${ws.id}/invitations`, { role: "member", email: "bob@example.test" }));

  const me = await json(bob("GET", "/v1/me"));
  assert.equal(me.invitations[0]?.inviter, "nameless@example.test");

  const preview = await json(bob("POST", "/v1/invitations/preview", { token: inv.token }));
  assert.equal(preview.inviter, "nameless@example.test");
});

test("PATCH /v1/workspaces/:id/members/:target with the member's current role skips credential revocation and broadcasts", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const aliceTokens = await h.login("alice");
  const bobTokens = await h.login("bob");
  const alice = h.as(aliceTokens);

  const ws = await json(alice("POST", "/v1/workspaces", { name: "Team" }));
  await json(alice("POST", `/v1/workspaces/${ws.id}/members`, { role: "member", emails: ["bob@example.test"] }));

  const key = await stationKey();
  const enr = await json(alice("POST", `/v1/workspaces/${ws.id}/enrollments`, { name: "box" }));
  assert.equal((await enroll(h, key, enr.token)).status, 200);

  const ts = h.now();
  const stRes = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": key.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await key.sign(`stillfail-station-connect-v1:${h.origin}:${key.id}:${ts}`),
    },
  });
  assert.equal(stRes.status, 101);
  const stationWs = stRes.webSocket!;
  const stationFrames: Array<{ type?: string; kind?: string; id?: string; at?: number }> = [];
  stationWs.addEventListener("message", (ev) => {
    if (ev.data !== "pong") stationFrames.push(JSON.parse(ev.data as string));
  });
  stationWs.accept();
  t.after(() => stationWs.close());

  const evRes = await h.fetch("/v1/events", {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": `stillfail-events, stillfail-token.${bobTokens.access_token}`,
    },
  });
  assert.equal(evRes.status, 101);
  const bobWs = evRes.webSocket!;
  const bobFrames: unknown[] = [];
  bobWs.addEventListener("message", (ev) => {
    if (ev.data !== "pong") bobFrames.push(JSON.parse(ev.data as string));
  });
  bobWs.accept();
  t.after(() => bobWs.close());

  await h.settled();
  await h.heard(stationWs);
  await h.heard(bobWs);

  // Real role change member -> admin revokes old credentials and notifies station + member.
  await json(alice("PATCH", `/v1/workspaces/${ws.id}/members/${bobTokens.subject}`, { role: "admin" }));
  await h.settled();
  await h.heard(stationWs);
  await h.heard(bobWs);
  const firstRevokes = stationFrames.filter((f) => f.type === "revoke" && f.id === bobTokens.subject);
  assert.equal(firstRevokes.length, 1);

  const dir = await h.object("DIRECTORY", "primary");
  const revAtBefore = ((await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws.id, bobTokens.subject))[0] as { at: number }).at;

  // Advance clock and repeat the same role (e.g., retry / double-click): must be a no-op with zero revocations or pushes.
  await later(h, 60);
  stationFrames.length = 0;
  bobFrames.length = 0;

  const sameView = await json(alice("PATCH", `/v1/workspaces/${ws.id}/members/${bobTokens.subject}`, { role: "admin" }));
  assert.equal(sameView.members.find((m: { sub: string }) => m.sub === bobTokens.subject)?.role, "admin");
  await h.settled();
  await h.heard(stationWs);
  await h.heard(bobWs);

  assert.deepEqual(
    stationFrames.filter((f) => f.type === "revoke"),
    [],
    "same-role PATCH must not push credential revocations to stations",
  );
  assert.deepEqual(bobFrames, [], "same-role PATCH must not push redundant events to the member");
  const revAtAfter = ((await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws.id, bobTokens.subject))[0] as { at: number }).at;
  assert.equal(revAtAfter, revAtBefore, "same-role PATCH must not bump revocation timestamp");

  // Subsequent real role change admin -> member still revokes credentials.
  await json(alice("PATCH", `/v1/workspaces/${ws.id}/members/${bobTokens.subject}`, { role: "member" }));
  await h.settled();
  await h.heard(stationWs);
  const demoteRevokes = stationFrames.filter((f) => f.type === "revoke" && f.id === bobTokens.subject);
  assert.equal(demoteRevokes.length, 1);
});
