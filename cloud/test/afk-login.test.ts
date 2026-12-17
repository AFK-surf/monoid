import assert from "node:assert/strict";
import test from "node:test";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import { harness } from "./harness.ts";

type Cloud = Awaited<ReturnType<typeof harness>>;
const callback = "http://127.0.0.1:32145/oauth/callback";
async function start(h: Cloud, provider = "afk", headers = {}, prompt?: string) {
  const state = randomSecret(), verifier = randomSecret();
  const query = new URLSearchParams({ state, redirect_uri: callback, code_challenge: await digest(verifier), code_challenge_method: "S256" });
  if (prompt) query.set("prompt", prompt);
  const response = await h.fetch(`/v1/auth/${provider}/start?${query}`, { redirect: "manual", headers });
  return { response, verifier, state };
}

async function authorize(h: Cloud, sub: string, claims: Record<string, unknown>, invalid?: string) {
  const { response, verifier, state } = await start(h);
  assert.equal(response.status, 302);
  const auth = new URL(response.headers.get("location")!);
  assert.equal(auth.origin, "https://afk.example.test");
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(auth.searchParams.get("prompt"), null);
  const code = randomSecret(), id = auth.searchParams.get("state")!;
  h.codes.set(code, { sub, claims, invalid, nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
  const back = await h.fetch(`/v1/auth/afk/callback?state=${id}&code=${code}`, { headers: { cookie: response.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
  assert.equal(back.status, 302);
  const finish = new URL(back.headers.get("location")!);
  assert.equal(finish.searchParams.get("state"), state);
  return { finish, verifier };
}

async function exchange(h: Cloud, finish: URL, verifier: string) {
  if (finish.searchParams.has("error")) return null;
  const tokens = await h.fetch("/v1/auth/token", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: finish.searchParams.get("code"), code_verifier: verifier, redirect_uri: callback }) });
  assert.equal(tokens.status, 200);
  return await tokens.json() as Tokens;
}

async function login(h: Cloud, sub: string, claims: Record<string, unknown> = {}, invalid?: string) {
  const { finish, verifier } = await authorize(h, sub, claims, invalid);
  return exchange(h, finish, verifier);
}

test("only exchanging an AFK login creates the user and applies pending access", async t => {
  const h = await harness({ afk: true });
  t.after(() => h.close());
  const dir = await h.object("DIRECTORY", "primary");
  const owner = await h.login("owner");
  const ws = await (await h.as(owner)("POST", "/v1/workspaces", { name: "Example" })).json() as { id: string };
  const sub = "usr_pending", email = "pending@example.test";
  await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", ws.id, email, owner.subject, h.now());
  await dir.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, 1, 1, ?, ?)", email, owner.subject, h.now());
  const picture = "https://avatar.example.test/" + "a".repeat(1100);
  const { finish, verifier } = await authorize(h, sub, { email, picture });
  assert.ok(finish.searchParams.has("code"));
  assert.deepEqual(await dir.sqlRows("SELECT sub FROM users WHERE sub = ?", sub), []);
  assert.deepEqual(await dir.sqlRows("SELECT user_sub FROM federated_identities WHERE external_sub = ?", sub), [{ user_sub: sub }]);
  assert.deepEqual(await dir.sqlRows("SELECT sub FROM members WHERE workspace = ? AND sub = ?", ws.id, sub), []);
  assert.equal((await exchange(h, finish, verifier))?.subject, sub);
  assert.deepEqual(await dir.sqlRows("SELECT beta, admitted, picture FROM users WHERE sub = ?", sub), [{ beta: 1, admitted: "granted", picture: picture.slice(0, 1024) }]);
  assert.deepEqual(await dir.sqlRows("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws.id, sub), [{ role: "member" }]);
  assert.deepEqual(await dir.sqlRows("SELECT email FROM pending WHERE email = ?", email), []);
  assert.deepEqual(await dir.sqlRows("SELECT email FROM added WHERE workspace = ? AND email = ?", ws.id, email), []);
});

test("AFK verifies the authorization code and preserves a linked workspace across email changes", async t => {
  const h = await harness({ afk: true, mail: true, apple: true, loginLimitTimes: 8 });
  t.after(() => h.close());
  const { response } = await start(h, "google");
  const html = await response.text();
  assert.match(html, /value="afk"[\s\S]*value="google"[\s\S]*value="apple"[\s\S]*value="email"/);
  assert.match(response.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/afk.example.test/);
  assert.equal((await login(h, "usr_new"))?.subject, "usr_new");
  const old = await h.login("legacy");
  const created = await h.as(old)("POST", "/v1/workspaces", { name: "Example" });
  assert.equal(created.status, 200);
  const ws = (await created.json() as { id: string }).id;
  const linked = await login(h, "usr_linked", { email: old.email });
  assert.equal(linked?.subject, old.subject);
  const renamed = await login(h, "usr_linked", { email: "renamed@example.test" });
  assert.equal(renamed?.subject, old.subject);
  const me = await (await h.as(renamed!)("GET", "/v1/me")).json() as { workspaces: { id: string; role: string }[] };
  assert.deepEqual(me.workspaces.map(w => [w.id, w.role]), [[ws, "owner"]]);
});

test("AFK requires the OIDC token type, audience, authorized party, lifetime, nonce and verified email", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 8 });
  t.after(() => h.close());
  for (const invalid of ["typ", "algorithm"]) assert.equal(await login(h, "usr_test", {}, invalid), null);
  for (const claims of [{ aud: "other" }, { aud: ["afk-client", "other"] }, { azp: "other" }, { nonce: "different" },
    { email_verified: false }, { email: "invalid" }, { iat: h.now() + 31 }, { exp: h.now() - 1 }])
    assert.equal(await login(h, "usr_test", claims), null, JSON.stringify(claims));
  assert.equal((await login(h, "usr_test", { aud: ["afk-client", "other"], azp: "afk-client" }))?.subject, "usr_test");
});

test("AFK binds established email and Apple accounts, protects admin email and removes links on deletion", async t => {
  const h = await harness({ afk: true });
  t.after(() => h.close());
  const dir = await h.object("DIRECTORY", "primary");
  for (const sub of ["em-existing", "apple_existing"]) {
    const email = sub + "@example.test";
    await dir.upsertUser({ sub, email, name: "Example", picture: "" });
    const external = "usr_" + sub;
    const linked = await login(h, external, { email });
    assert.equal(linked?.subject, sub);
    const ws = await (await h.as(linked!)("POST", "/v1/workspaces", { name: "Example" })).json() as { id: string };
    const renamed = await login(h, external, { email: "updated-" + email });
    assert.equal(renamed?.subject, sub);
    assert.equal((await h.as(renamed!)("GET", "/v1/workspaces/" + ws.id)).status, 200);
    assert.equal((await h.as(renamed!)("DELETE", "/v1/me")).status, 200);
    assert.deepEqual(await dir.sqlRows("SELECT user_sub FROM federated_identities WHERE user_sub = ?", sub), []);
  }
  await dir.upsertUser({ sub: "apple_unlinked", email: "alice@example.test", name: "", picture: "" });
  const admin = await login(h, "usr_admin", { email: "alice@example.test" });
  assert.equal(admin?.subject, "usr_admin");
  assert.equal((await h.as(admin!, "admin")("GET", "/v1/admin/me")).status, 200);
  assert.match((await login(h, "pw-reserved"))!.subject, /^afk-/);
  const numeric = await login(h, "123456789");
  assert.equal(numeric?.subject, "afk-" + (await digest("https://afk.example.test\0" + "123456789")).slice(0, 32));
});

test("device and guest sign-ins use the AFK client alongside the operator's own OIDC provider", async t => {
  const guest = "https://app.still.fail", secret = "s".repeat(40);
  const h = await harness({ origin: "https://app.monoid.build", afk: true, oidc: true, guests: [{ origin: guest }], forwardSecret: secret });
  t.after(() => h.close());
  const health = await (await h.fetch("/healthz")).json() as { afk_login: boolean };
  assert.equal(health.afk_login, true);
  const own = await h.login("example");
  assert.match(own.subject, /^oi-/);
  const headers = { "x-stillfail-forwarded-origin": guest, "x-stillfail-forward-secret": secret };
  const { response } = await start(h, "afk", headers);
  assert.equal(new URL(response.headers.get("location")!).searchParams.get("redirect_uri"), guest + "/v1/auth/afk/callback");
  const id = randomSecret(), verifier = randomSecret();
  const started = await h.fetch("/v1/auth/device", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_challenge: await digest(verifier), name: "Example CLI" }) });
  assert.equal(started.status, 200);
  const page = await h.fetch("/v1/auth/device/" + id);
  assert.match(await page.text(), /Example CLI[\s\S]*value="afk"/);
  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const redirect = await h.fetch("/v1/auth/login/" + id, { method: "POST", redirect: "manual", headers: { cookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: cookie.split("=")[1]!, via: "afk" }).toString() });
  const auth = new URL(redirect.headers.get("location")!);
  const code = randomSecret();
  h.codes.set(code, { sub: "usr_cli", nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
  const callbackPath = `/v1/auth/afk/callback?state=${id}&code=${code}`;
  assert.equal((await h.fetch(callbackPath, { redirect: "manual" })).status, 400);
  const done = await h.fetch(callbackPath, { redirect: "manual", headers: { cookie } });
  assert.equal(new URL(done.headers.get("location")!).pathname, "/v1/auth/device/complete");
  assert.equal((await h.fetch(callbackPath, { redirect: "manual", headers: { cookie } })).status, 400);
  const poll = await h.fetch("/v1/auth/device/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, code_verifier: verifier }) });
  assert.equal((await poll.json() as Tokens).subject, "usr_cli");
});

test("AFK binds the existing Google admin and refuses to bind a second AFK identity by email", async t => {
  const h = await harness({ afk: true });
  t.after(() => h.close());
  const google = await h.login("alice");
  const admin = await login(h, "usr_original", { email: google.email });
  assert.equal(admin?.subject, google.subject);
  assert.equal((await h.as(admin!, "admin")("GET", "/v1/admin/me")).status, 200);
  assert.equal(await login(h, "usr_other", { email: google.email }), null);
  assert.equal((await login(h, "usr_original", { email: google.email }))?.subject, google.subject);
});

test("a failed AFK discovery is cached and the same login can continue with Google", async t => {
  let requests = 0;
  const h = await harness({ afk: true, afkDiscovery: () => { requests++; return 503; } });
  t.after(() => h.close());
  const { response } = await start(h, "google", { "accept-language": "en" });
  const post = await chooser(h, response);
  const retry = await post("afk");
  assert.equal(retry.status, 200);
  assert.match(await retry.text(), /AFK is unavailable/);
  assert.equal(requests, 1);
  const google = await post("google");
  assert.equal(google.status, 302);
  assert.equal(new URL(google.headers.get("location")!).origin, "https://accounts.google.com");
});

async function chooser(h: Cloud, response: Awaited<ReturnType<Cloud["fetch"]>>) {
  assert.equal(response.status, 200);
  const page = await response.text();
  const action = /action="(\/v1\/auth\/login\/[A-Za-z0-9_-]+)"/.exec(page)![1]!;
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return (via: string) => h.fetch(action, { method: "POST", redirect: "manual",
    headers: { cookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: cookie.split("=")[1]!, via }).toString() });
}

for (const failure of [503, "network", "wrong-issuer"] as const) {
  test(`direct AFK sign-in can continue with Google after discovery fails (${failure})`, async t => {
    const h = await harness({ afk: true, afkDiscovery: () => {
      if (failure === "network") throw new Error("offline");
      return failure;
    } });
    t.after(() => h.close());
    const { response } = await start(h, "afk", { "accept-language": "en" });
    assert.match(await response.clone().text(), /AFK is unavailable/);
    const post = await chooser(h, response);
    const google = await post("google");
    assert.equal(google.status, 302);
    assert.equal(new URL(google.headers.get("location")!).origin, "https://accounts.google.com");
  });
}

test("an AFK-only site gives a retryable error when discovery fails", async t => {
  const h = await harness({ afk: true, noGoogle: true, afkDiscovery: () => 503 });
  t.after(() => h.close());
  const { response } = await start(h, "afk", { "accept-language": "en" });
  const page = await response.clone().text();
  assert.match(page, /AFK is unavailable/);
  assert.match(page, /value="afk"/);
  assert.doesNotMatch(page, /value="google"/);
  const post = await chooser(h, response);
  const retry = await post("afk");
  assert.equal(retry.status, 200);
  assert.match(await retry.text(), /AFK is unavailable/);
});

for (const provider of ["afk", "google"]) {
  test(`${provider}/start accepts only the explicit AFK account selection prompt`, async t => {
    const h = await harness({ afk: true });
    t.after(() => h.close());
    for (const prompt of [undefined, "select_account", "evil", "none"]) {
      const { response } = await start(h, provider, {}, prompt);
      const next = provider === "afk" ? response : await (await chooser(h, response))("afk");
      assert.equal(next.status, 302);
      assert.equal(new URL(next.headers.get("location")!).searchParams.get("prompt"), prompt === "select_account" ? prompt : null);
    }
  });
}

test("the organization console's host says how to sign in and signs in with AFK through the public host", async t => {
  const review = JSON.stringify([{ email: "lin@example.com", password: "p".repeat(16) }]);
  const h = await harness({ afk: true, afkName: " Example AFK \n", reviewAccounts: review });
  t.after(() => h.close());
  const methods = await h.fetchOrg("/v1/auth/methods");
  assert.equal(methods.status, 200);
  assert.equal(methods.headers.get("cache-control"), "no-store");
  assert.deepEqual(await methods.json(), { afk: true, afk_name: "Example AFK", google: true, apple: false, email: false, password: true });
  const org = "https://org.relay.example", state = randomSecret(), verifier = randomSecret();
  const query = new URLSearchParams({ name: "Organization console", state, code_challenge: await digest(verifier), code_challenge_method: "S256",
    redirect_uri: org + "/auth/callback", prompt: "select_account" });
  const begin = await h.fetchOrg(`/v1/auth/afk/start?${query}`, { redirect: "manual" });
  assert.equal(begin.status, 302);
  assert.equal(begin.headers.get("location"), `${h.origin}/v1/auth/afk/start?${query}`);
  const response = await h.fetch(`/v1/auth/afk/start?${query}`, { redirect: "manual" });
  assert.equal(response.status, 302);
  const auth = new URL(response.headers.get("location")!);
  assert.equal(auth.origin, "https://afk.example.test");
  assert.equal(auth.searchParams.get("prompt"), "select_account");
  const code = randomSecret();
  h.codes.set(code, { sub: "usr_org", nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
  const back = await h.fetch(`/v1/auth/afk/callback?state=${auth.searchParams.get("state")}&code=${code}`,
    { headers: { cookie: response.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
  assert.equal(back.status, 302);
  const finish = new URL(back.headers.get("location")!);
  assert.equal(finish.origin + finish.pathname, org + "/auth/callback");
  assert.equal(finish.searchParams.get("state"), state);
  const exchanged = await h.fetchOrg("/v1/auth/token", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: finish.searchParams.get("code"), code_verifier: verifier, redirect_uri: org + "/auth/callback" }) });
  assert.equal(exchanged.status, 200);
  const tokens = await exchanged.json() as Tokens;
  assert.equal(tokens.subject, "usr_org");
  const authorization = `Bearer ${tokens.access_token}`;
  const orgs = await h.fetchOrg("/v1/orgs", { headers: { authorization } });
  assert.equal(orgs.status, 200);
  assert.deepEqual((await orgs.json() as { orgs: unknown[] }).orgs, []);
  for (const path of ["/v1/admin/me", "/v1/workspaces"]) {
    const refused = await h.fetchOrg(path, { headers: { authorization } });
    assert.equal(refused.status, 404, path);
    await refused.body?.cancel();
  }
});

test("the sign-in methods say what is off, and nothing when signing in is not set up", async t => {
  const plain = await harness({});
  t.after(() => plain.close());
  for (const fetch of [plain.fetch, plain.fetchOrg, plain.fetchAdmin, plain.fetchBeta]) {
    const methods = await fetch("/v1/auth/methods");
    assert.equal(methods.status, 200);
    assert.deepEqual(await methods.json(), { afk: false, afk_name: "AFK", google: true, apple: false, email: false, password: false });
  }
  const off = await harness({ noGoogle: true });
  t.after(() => off.close());
  const methods = await off.fetchOrg("/v1/auth/methods");
  assert.equal(methods.status, 200);
  assert.deepEqual(await methods.json(), { afk: false, afk_name: "AFK", google: false, apple: false, email: false, password: false });
  const start = await off.fetchOrg("/v1/auth/afk/start?state=x", { redirect: "manual" });
  assert.equal(start.status, 503);
  await start.body?.cancel();
});
