import assert from "node:assert/strict";
import test from "node:test";
import { afkPrimary } from "../src/afk.ts";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import type { Env } from "../src/env.ts";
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

async function authorize(
  h: Cloud,
  sub: string,
  claims: Record<string, unknown>,
  invalid?: string,
  extra: { kid?: string; header?: Record<string, unknown> } = {},
) {
  const { response, verifier, state } = await start(h);
  assert.equal(response.status, 302);
  const auth = new URL(response.headers.get("location")!);
  assert.equal(auth.origin, "https://afk.example.test");
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(auth.searchParams.get("prompt"), null);
  const code = randomSecret(), id = auth.searchParams.get("state")!;
  h.codes.set(code, { sub, claims, invalid, ...extra, nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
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

async function login(
  h: Cloud,
  sub: string,
  claims: Record<string, unknown> = {},
  invalid?: string,
  extra: { kid?: string; header?: Record<string, unknown> } = {},
) {
  const { finish, verifier } = await authorize(h, sub, claims, invalid, extra);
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

test("the organization console's host is rejected without the enterprise plugin", async t => {
  const h = await harness({ afk: true, afkName: " Example AFK \n" });
  t.after(() => h.close());
  const methods = await h.fetchOrg("/v1/auth/methods");
  assert.equal(methods.status, 421);
  assert.deepEqual(await methods.json(), { error: "invalid_origin" });
});

test("the sign-in methods say what is off, and nothing when signing in is not set up", async t => {
  const plain = await harness({});
  t.after(() => plain.close());
  for (const fetch of [plain.fetch, plain.fetchAdmin, plain.fetchBeta]) {
    const methods = await fetch("/v1/auth/methods");
    assert.equal(methods.status, 200);
    assert.deepEqual(await methods.json(), { afk: false, afk_name: "AFK", google: true, apple: false, email: false, password: false });
  }
  const off = await harness({ noGoogle: true });
  t.after(() => off.close());
  const methods = await off.fetchAdmin("/v1/auth/methods");
  assert.equal(methods.status, 200);
  assert.deepEqual(await methods.json(), { afk: false, afk_name: "AFK", google: false, apple: false, email: false, password: false });
  const start = await off.fetchAdmin("/v1/auth/afk/start?state=x", { redirect: "manual" });
  assert.equal(start.status, 503);
  await start.body?.cancel();
});

test("AFK rejects RS256 downgrade even when the JWKS also carries a valid RSA public key", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 8, afkJwks: (keys) => [...keys, h.afk.rsaPublicJwk()] });
  t.after(() => h.close());
  assert.equal((await login(h, "usr_ok"))?.subject, "usr_ok");
  assert.equal(h.afk.keysFetched(), 1);
  assert.equal(await login(h, "usr_rs", {}, "rs256"), null);
  assert.equal(await login(h, "usr_rs_kid", {}, "rs256", { kid: "afk-1" }), null);
  assert.equal(await login(h, "usr_hs", {}, "algorithm"), null);
  assert.equal(await login(h, "usr_none", {}, "none"), null);
  assert.equal(h.afk.keysFetched(), 1);
});

test("AFK rejects crit, embedded key headers, tampered payloads or signatures, and future nbf", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 16 });
  t.after(() => h.close());
  for (const invalid of ["crit", "jwk", "short-sig"]) {
    assert.equal(await login(h, "usr_bad", {}, invalid), null, invalid);
  }
  for (const header of [
    { typ: "afk-identity+jwt" },
    { jku: "https://evil.example.test/jwks.json" },
    { x5c: ["AAAA"] },
    { x5u: "https://evil.example.test/cert.pem" },
    { kid: "" },
    { kid: "bad\x00kid" },
    { kid: "k".repeat(257) },
  ]) {
    assert.equal(await login(h, "usr_bad", {}, undefined, { header }), null, JSON.stringify(header));
  }
  assert.equal(await login(h, "usr_nbf", { nbf: h.now() + 31 }), null);
  // None of the invalid headers, signature lengths, or claims should have triggered a JWKS fetch.
  assert.equal(h.afk.keysFetched(), 0);
  // Well-formed tokens with tampered payloads or signatures fetch JWKS once and fail verification.
  for (const invalid of ["tamper-sig", "tamper-payload"]) {
    assert.equal(await login(h, "usr_bad", {}, invalid), null, invalid);
  }
  assert.equal(h.afk.keysFetched(), 1);
  assert.equal((await login(h, "usr_nbf_ok", { nbf: h.now() + 30 }))?.subject, "usr_nbf_ok");
  assert.equal(h.afk.keysFetched(), 1);
});

test("AFK refreshes JWKS once on key rotation and rate-limits unknown forged kids", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 16 });
  t.after(() => h.close());
  assert.equal((await login(h, "usr_k1"))?.subject, "usr_k1");
  assert.equal(h.afk.keysFetched(), 1);
  // Same cached kid does not re-fetch JWKS.
  assert.equal((await login(h, "usr_k1_again"))?.subject, "usr_k1_again");
  assert.equal(h.afk.keysFetched(), 1);

  // Rotation to a new kid triggers one forced refresh and succeeds.
  h.afk.rotate("afk-2");
  assert.equal((await login(h, "usr_k2"))?.subject, "usr_k2");
  assert.equal(h.afk.keysFetched(), 2);

  // Forged unknown kids are blocked by the 30s refresh cooldown.
  assert.equal(await login(h, "usr_fake1", {}, "unknown-kid", { kid: "forged-1" }), null);
  assert.equal(await login(h, "usr_fake2", {}, "unknown-kid", { kid: "forged-2" }), null);
  assert.equal(h.afk.keysFetched(), 2);

  // After the cooldown passes, one more forced refresh is allowed for a real rotation.
  await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 31 }) });
  h.afk.rotate("afk-3");
  assert.equal((await login(h, "usr_k3"))?.subject, "usr_k3");
  assert.equal(h.afk.keysFetched(), 3);
});

test("AFK accepts auth.afk.surf id_token claims without name or picture", async t => {
  const h = await harness({ afk: true });
  t.after(() => h.close());
  const sub = "usr_01HQXYZABCDEF";
  const email = "member@example.test";
  const tokens = await login(h, sub, {
    email,
    jti: "jti_01HQXYZ",
    sid: "sid_01HQXYZ",
    amr: ["pwd"],
    auth_time: h.now() - 5,
    name: undefined,
    picture: undefined,
  });
  assert.equal(tokens?.subject, sub);
  assert.equal(tokens?.email, email);
  assert.equal(tokens?.name, "");
  const dir = await h.object("DIRECTORY", "primary");
  assert.deepEqual(await dir.sqlRows("SELECT sub, email, name, picture FROM users WHERE sub = ?", sub), [{ sub, email, name: "", picture: "" }]);
});

test("AFK discovery rejects issuers that do not advertise ML-DSA-87", async t => {
  const h = await harness({ afk: true, afkDiscovery: () => "wrong-alg" });
  t.after(() => h.close());
  const { response } = await start(h, "afk", { "accept-language": "en" });
  assert.match(await response.text(), /AFK is unavailable/);
});

test("AFK JWKS skips unrelated key types and rejects documents with no valid ML-DSA-87 keys", async t => {
  const h = await harness({ afk: true, afkJwks: (keys) => [{ kty: "RSA", alg: "RS256", kid: "old", n: "abc", e: "AQAB" }, ...keys] });
  t.after(() => h.close());
  assert.equal((await login(h, "usr_mixed"))?.subject, "usr_mixed");

  const empty = await harness({ afk: true, afkJwks: () => [{ kty: "RSA", alg: "RS256", kid: "old", n: "abc", e: "AQAB" }] });
  t.after(() => empty.close());
  assert.equal(await login(empty, "usr_empty"), null);
});

test("AFK JWKS rejects use: null keys", async t => {
  const h = await harness({ afk: true, afkJwks: (keys) => keys.map((key) => ({ ...key, use: null })) });
  t.after(() => h.close());
  assert.equal(await login(h, "usr_null_use"), null);
  assert.equal(h.afk.keysFetched(), 1);
});

test("AFK fails closed when an expired JWKS fails to refresh, including during cooldown", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 8 });
  t.after(() => h.close());
  assert.equal((await login(h, "usr_warm"))?.subject, "usr_warm");
  assert.equal(h.afk.keysFetched(), 1);

  // Move both the Worker clock and mock issuer clock past the 600 s JWKS TTL.
  await h.afk.advance(601);
  h.afk.setJwksStatus(500);
  // First attempt after expiry tries to refresh and fails.
  assert.equal(await login(h, "usr_expired_1"), null);
  assert.equal(h.afk.keysFetched(), 2);
  // Second attempt inside the 30 s cooldown must fail closed without serving the stale key or refetching.
  assert.equal(await login(h, "usr_expired_2"), null);
  assert.equal(h.afk.keysFetched(), 2);

  // After the cooldown ends and JWKS recovers, a fresh token succeeds.
  await h.afk.advance(31);
  h.afk.setJwksStatus(200);
  assert.equal((await login(h, "usr_recovered"))?.subject, "usr_recovered");
  assert.equal(h.afk.keysFetched(), 3);
});

test("AFK coalesces concurrent callbacks for the same rotated kid into one JWKS fetch", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 8 });
  t.after(() => h.close());
  assert.equal((await login(h, "usr_init"))?.subject, "usr_init");
  assert.equal(h.afk.keysFetched(), 1);

  const prepare = async (sub: string) => {
    const { response, verifier, state } = await start(h);
    assert.equal(response.status, 302);
    const auth = new URL(response.headers.get("location")!);
    const code = randomSecret(), id = auth.searchParams.get("state")!;
    h.codes.set(code, { sub, nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    return { path: `/v1/auth/afk/callback?state=${id}&code=${code}`, cookie, verifier, state };
  };
  const first = await prepare("usr_rot_1");
  const second = await prepare("usr_rot_2");

  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let resolveBothTokens!: () => void;
  const bothTokens = new Promise<void>((resolve) => { resolveBothTokens = resolve; });
  let tokensSeen = 0;
  h.afk.setOnTokenFetch(() => {
    if (++tokensSeen === 2) resolveBothTokens();
  });
  let resolveJwksStarted!: () => void;
  const jwksStarted = new Promise<void>((resolve) => { resolveJwksStarted = resolve; });
  h.afk.rotate("afk-2");
  h.afk.setJwksGate(gate, () => resolveJwksStarted());

  const run = async (flow: Awaited<ReturnType<typeof prepare>>) => {
    const back = await h.fetch(flow.path, { headers: { cookie: flow.cookie }, redirect: "manual" });
    assert.equal(back.status, 302);
    const finish = new URL(back.headers.get("location")!);
    assert.equal(finish.searchParams.get("state"), flow.state);
    return exchange(h, finish, flow.verifier);
  };
  const p1 = run(first);
  const p2 = run(second);
  await Promise.all([bothTokens, jwksStarted]);
  releaseGate();
  const [t1, t2] = await Promise.all([p1, p2]);
  assert.equal(t1?.subject, "usr_rot_1");
  assert.equal(t2?.subject, "usr_rot_2");
  assert.equal(h.afk.keysFetched(), 2);
});

test("afkPrimary requires configured AFK OIDC and an explicit truthy flag", () => {
  const configured = {
    AFK_OIDC_ISSUER: "https://afk.example.test",
    AFK_OIDC_CLIENT_ID: "afk-client",
    AFK_OIDC_CLIENT_SECRET: "afk-secret",
  } as Env;
  assert.equal(afkPrimary({} as Env), false);
  assert.equal(afkPrimary({ AFK_OIDC_PRIMARY: "1" } as Env), false);
  assert.equal(afkPrimary(configured), false);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: "0" }), false);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: "false" }), false);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: " " }), false);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: "1" }), true);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: " 1 " }), true);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: "true" }), true);
  assert.equal(afkPrimary({ ...configured, AFK_OIDC_PRIMARY: " TRUE " }), true);
});

test("AFK_OIDC_PRIMARY redirects browser sign-in directly to AFK and keeps /v1/auth/methods compatible", async t => {
  const off = await harness({ afk: true, mail: true, apple: true });
  t.after(() => off.close());
  const offStart = await start(off, "google");
  assert.equal(offStart.response.status, 200);
  assert.match(await offStart.response.text(), /value="afk"/);

  const h = await harness({ afk: true, afkPrimary: true, mail: true, apple: true, loginLimitTimes: 8 });
  t.after(() => h.close());
  const methods = await h.fetch("/v1/auth/methods");
  assert.equal(methods.status, 200);
  assert.deepEqual(await methods.json(), { afk: true, afk_name: "AFK", google: true, apple: true, email: true, password: false });

  // Direct 302 from /v1/auth/google/start with prompt=select_account preserved end-to-end.
  const { response, verifier, state } = await start(h, "google", {}, "select_account");
  assert.equal(response.status, 302);
  const auth = new URL(response.headers.get("location")!);
  assert.equal(auth.origin, "https://afk.example.test");
  assert.equal(auth.searchParams.get("prompt"), "select_account");
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  const code = randomSecret(), id = auth.searchParams.get("state")!;
  h.codes.set(code, { sub: "usr_direct", nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
  const back = await h.fetch(`/v1/auth/afk/callback?state=${id}&code=${code}`, {
    headers: { cookie: response.headers.get("set-cookie")!.split(";")[0]! },
    redirect: "manual",
  });
  assert.equal(back.status, 302);
  const finish = new URL(back.headers.get("location")!);
  assert.equal(finish.searchParams.get("state"), state);
  assert.equal((await exchange(h, finish, verifier))?.subject, "usr_direct");

  // Unrecognized prompt values are still dropped.
  const evilPrompt = await start(h, "google", {}, "none");
  assert.equal(evilPrompt.response.status, 302);
  assert.equal(new URL(evilPrompt.response.headers.get("location")!).searchParams.get("prompt"), null);

  // Explicit ?choose=1 keeps emergency access to the chooser page.
  const fallbackState = randomSecret(), fallbackVerifier = randomSecret();
  const fallbackQuery = new URLSearchParams({
    state: fallbackState,
    redirect_uri: callback,
    code_challenge: await digest(fallbackVerifier),
    code_challenge_method: "S256",
    choose: "1",
  });
  const fallback = await h.fetch(`/v1/auth/google/start?${fallbackQuery}`, { redirect: "manual", headers: { "accept-language": "en" } });
  assert.equal(fallback.status, 200);
  const fallbackHtml = await fallback.text();
  assert.match(fallbackHtml, /value="afk"[\s\S]*value="google"[\s\S]*value="apple"[\s\S]*value="email"/);
  assert.match(fallbackHtml, /value="afk"><svg(?:(?!<\/button>)[\s\S])*?M9 1 1 16h4l4-8 4 8h4z(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with AFK<\/button>/);
  assert.match(fallbackHtml, /value="google"><svg(?:(?!<\/button>)[\s\S])*?#4285F4(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with Google<\/button>/);

  // Explicit ?choose=1 on an identity client also preserves distinct AFK and Google button labels and icons.
  const idFallbackQuery = new URLSearchParams({
    client_id: "monoid-link",
    nonce: randomSecret(),
    state: randomSecret(),
    redirect_uri: "monoidlink://auth/callback",
    code_challenge: await digest(randomSecret()),
    code_challenge_method: "S256",
    choose: "1",
  });
  const idFallback = await h.fetch(`/v1/auth/google/start?${idFallbackQuery}`, { redirect: "manual", headers: { "accept-language": "en" } });
  assert.equal(idFallback.status, 200);
  const idFallbackHtml = await idFallback.text();
  assert.match(idFallbackHtml, /value="afk"><svg(?:(?!<\/button>)[\s\S])*?M9 1 1 16h4l4-8 4 8h4z(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with AFK<\/button>/);
  assert.match(idFallbackHtml, /value="google"><svg(?:(?!<\/button>)[\s\S])*?#4285F4(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with Google<\/button>/);

  // Identity client flow also redirects straight to AFK and exchanges for an identity_token.
  const idState = randomSecret(), idVerifier = randomSecret(), idNonce = randomSecret();
  const idCallback = "monoidlink://auth/callback";
  const idQuery = new URLSearchParams({
    client_id: "monoid-link",
    nonce: idNonce,
    state: idState,
    redirect_uri: idCallback,
    code_challenge: await digest(idVerifier),
    code_challenge_method: "S256",
  });
  const idStart = await h.fetch(`/v1/auth/google/start?${idQuery}`, { redirect: "manual" });
  assert.equal(idStart.status, 302);
  const idAuth = new URL(idStart.headers.get("location")!);
  assert.equal(idAuth.origin, "https://afk.example.test");
  const idCode = randomSecret(), idAttempt = idAuth.searchParams.get("state")!;
  h.codes.set(idCode, { sub: "usr_id_direct", nonce: idAuth.searchParams.get("nonce")!, challenge: idAuth.searchParams.get("code_challenge")! });
  const idBack = await h.fetch(`/v1/auth/afk/callback?state=${idAttempt}&code=${idCode}`, {
    headers: { cookie: idStart.headers.get("set-cookie")!.split(";")[0]! },
    redirect: "manual",
  });
  assert.equal(idBack.status, 302);
  const idFinish = new URL(idBack.headers.get("location")!);
  assert.equal(idFinish.searchParams.get("state"), idState);
  const idTokenRes = await h.fetch("/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: idFinish.searchParams.get("code"), code_verifier: idVerifier, redirect_uri: idCallback }),
  });
  assert.equal(idTokenRes.status, 200);
  const idTokenBody = await idTokenRes.json() as { identity_token: string; subject: string };
  assert.equal(idTokenBody.subject, "usr_id_direct");
  assert.ok(idTokenBody.identity_token);
});

test("AFK_OIDC_PRIMARY falls back to chooser when AFK discovery fails", async t => {
  const h = await harness({ afk: true, afkPrimary: true, afkDiscovery: () => 503 });
  t.after(() => h.close());
  const { response } = await start(h, "google", { "accept-language": "en" });
  assert.equal(response.status, 200);
  const html = await response.clone().text();
  assert.match(html, /AFK is unavailable/);
  assert.match(html, /value="afk"><svg(?:(?!<\/button>)[\s\S])*?M9 1 1 16h4l4-8 4 8h4z(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with AFK<\/button>/);
  assert.match(html, /value="google"><svg(?:(?!<\/button>)[\s\S])*?#4285F4(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with Google<\/button>/);
  const post = await chooser(h, response);
  const google = await post("google");
  assert.equal(google.status, 302);
  assert.equal(new URL(google.headers.get("location")!).origin, "https://accounts.google.com");
});

test("AFK_OIDC_PRIMARY renders single-button device auth and completes polling via AFK", async t => {
  // Even when custom OIDC discovery is down, AFK primary device page stays usable.
  const h = await harness({ afk: true, afkPrimary: true, afkName: "AFK ID", mail: true, apple: true, oidc: true, oidcDiscovery: () => 503 });
  t.after(() => h.close());
  const id = randomSecret(), verifier = randomSecret();
  const started = await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_challenge: await digest(verifier), name: "Example CLI" }),
  });
  assert.equal(started.status, 200);
  const page = await h.fetch("/v1/auth/device/" + id, { headers: { "accept-language": "en" } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/afk\.example\.test/);
  const html = await page.text();
  assert.match(html, /Example CLI/);
  assert.match(html, /Continue with AFK ID/);
  assert.doesNotMatch(html, /value="google"|value="apple"|value="email"/);
  assert.doesNotMatch(html, /is unavailable/);

  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const post = await h.fetch("/v1/auth/device/" + id, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: cookie.split("=")[1]! }).toString(),
  });
  assert.equal(post.status, 302);
  const auth = new URL(post.headers.get("location")!);
  assert.equal(auth.origin, "https://afk.example.test");
  const code = randomSecret();
  h.codes.set(code, { sub: "usr_cli_primary", nonce: auth.searchParams.get("nonce")!, challenge: auth.searchParams.get("code_challenge")! });
  const done = await h.fetch(`/v1/auth/afk/callback?state=${id}&code=${code}`, { redirect: "manual", headers: { cookie } });
  assert.equal(done.status, 302);
  assert.equal(new URL(done.headers.get("location")!).pathname, "/v1/auth/device/complete");
  const poll = await h.fetch("/v1/auth/device/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_verifier: verifier }),
  });
  assert.equal(poll.status, 200);
  assert.equal((await poll.json() as Tokens).subject, "usr_cli_primary");

  // Identity client device flow also renders a single AFK button and issues an identity_token.
  const idDev = randomSecret(), idDevVerifier = randomSecret(), idDevNonce = randomSecret();
  const idDevStart = await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: idDev, code_challenge: await digest(idDevVerifier), name: "Link CLI", client_id: "monoid-link", nonce: idDevNonce }),
  });
  assert.equal(idDevStart.status, 200);
  const idDevPage = await h.fetch("/v1/auth/device/" + idDev, { headers: { "accept-language": "en" } });
  assert.equal(idDevPage.status, 200);
  assert.match(idDevPage.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/afk\.example\.test/);
  const idDevHtml = await idDevPage.text();
  assert.match(idDevHtml, /Continue with AFK ID/);
  assert.doesNotMatch(idDevHtml, /value="apple"|value="email"/);
  const idDevCookie = idDevPage.headers.get("set-cookie")!.split(";")[0]!;
  const idDevPost = await h.fetch("/v1/auth/device/" + idDev, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: idDevCookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: idDevCookie.split("=")[1]! }).toString(),
  });
  assert.equal(idDevPost.status, 302);
  const idDevAuth = new URL(idDevPost.headers.get("location")!);
  const idDevCode = randomSecret();
  h.codes.set(idDevCode, { sub: "usr_link_cli", nonce: idDevAuth.searchParams.get("nonce")!, challenge: idDevAuth.searchParams.get("code_challenge")! });
  const idDevDone = await h.fetch(`/v1/auth/afk/callback?state=${idDev}&code=${idDevCode}`, { redirect: "manual", headers: { cookie: idDevCookie } });
  assert.equal(idDevDone.status, 302);
  const idDevPoll = await h.fetch("/v1/auth/device/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: idDev, code_verifier: idDevVerifier }),
  });
  assert.equal(idDevPoll.status, 200);
  const idDevBody = await idDevPoll.json() as { identity_token: string; subject: string };
  assert.equal(idDevBody.subject, "usr_link_cli");
  assert.ok(idDevBody.identity_token);
});

test("AFK_OIDC_PRIMARY device auth degrades gracefully when AFK discovery fails", async t => {
  // With fallback methods configured, GET and POST degrade to chooser with error banner.
  let discoveryStatus = 503;
  const h = await harness({ afk: true, afkPrimary: true, afkDiscovery: () => discoveryStatus });
  t.after(() => h.close());
  const id = randomSecret(), verifier = randomSecret();
  await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_challenge: await digest(verifier), name: "Example CLI" }),
  });
  const degraded = await h.fetch("/v1/auth/device/" + id, { headers: { "accept-language": "en" } });
  assert.equal(degraded.status, 200);
  assert.match(await degraded.clone().text(), /AFK is unavailable/);
  const post = await chooser(h, degraded);
  const google = await post("google");
  assert.equal(google.status, 302);
  assert.equal(new URL(google.headers.get("location")!).origin, "https://accounts.google.com");

  // Discovery succeeds at GET (hitting cache about to expire), then fails before POST while the device attempt is still valid.
  await h.afk.advance(31);
  discoveryStatus = 200;
  const warmId = randomSecret(), warmVerifier = randomSecret();
  await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: warmId, code_challenge: await digest(warmVerifier), name: "Warm CLI" }),
  });
  assert.equal((await h.fetch("/v1/auth/device/" + warmId, { headers: { "accept-language": "en" } })).status, 200);
  await h.afk.advance(590);
  const id2 = randomSecret(), verifier2 = randomSecret();
  await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: id2, code_challenge: await digest(verifier2), name: "Example CLI 2" }),
  });
  const okPage = await h.fetch("/v1/auth/device/" + id2, { headers: { "accept-language": "en" } });
  assert.equal(okPage.status, 200);
  const okCookie = okPage.headers.get("set-cookie")!.split(";")[0]!;
  await h.afk.advance(11);
  discoveryStatus = 503;
  const failedPost = await h.fetch("/v1/auth/device/" + id2, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: okCookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded", "accept-language": "en" },
    body: new URLSearchParams({ csrf: okCookie.split("=")[1]! }).toString(),
  });
  assert.equal(failedPost.status, 503);
  const failedHtml = await failedPost.text();
  assert.match(failedHtml, /AFK is unavailable/);
  assert.match(failedHtml, /value="google"/);

  // On an AFK-only deployment, GET renders a same-origin GET reload link with the error banner.
  const only = await harness({ afk: true, afkPrimary: true, noGoogle: true, afkDiscovery: () => 503 });
  t.after(() => only.close());
  const id3 = randomSecret(), verifier3 = randomSecret();
  await only.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: id3, code_challenge: await digest(verifier3), name: "AFK Only CLI" }),
  });
  const onlyPage = await only.fetch("/v1/auth/device/" + id3, { headers: { "accept-language": "en" } });
  assert.equal(onlyPage.status, 200);
  const onlyHtml = await onlyPage.text();
  assert.match(onlyHtml, /AFK is unavailable/);
  assert.match(onlyHtml, new RegExp(`href="/v1/auth/device/${id3}"`));
  assert.doesNotMatch(onlyHtml, /<form /);
});

test("AFK_OIDC_PRIMARY skips custom OIDC discovery on single-button device page and fetches it once on fallback", async t => {
  let afkStatus = 200;
  let oidcCalls = 0;
  const h = await harness({
    afk: true,
    afkPrimary: true,
    oidc: true,
    afkDiscovery: () => afkStatus,
    oidcDiscovery: () => {
      oidcCalls++;
      return 200;
    },
  });
  t.after(() => h.close());

  // Healthy AFK single-button device page must not call custom OIDC discovery at all.
  const okId = randomSecret(), okVerifier = randomSecret();
  await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: okId, code_challenge: await digest(okVerifier), name: "Primary CLI" }),
  });
  const okPage = await h.fetch("/v1/auth/device/" + okId, { headers: { "accept-language": "en" } });
  assert.equal(okPage.status, 200);
  assert.match(await okPage.text(), /Continue with AFK/);
  assert.equal(oidcCalls, 0);

  // When AFK discovery fails and device auth falls back to choosePage, custom OIDC discovery is called exactly once
  // and its button label remains Example SSO (not AFK).
  await h.afk.advance(601);
  afkStatus = 503;
  const fallbackId = randomSecret(), fallbackVerifier = randomSecret();
  await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: fallbackId, code_challenge: await digest(fallbackVerifier), name: "Fallback CLI" }),
  });
  const fallbackPage = await h.fetch("/v1/auth/device/" + fallbackId, { headers: { "accept-language": "en" } });
  assert.equal(fallbackPage.status, 200);
  const fallbackHtml = await fallbackPage.text();
  assert.match(fallbackHtml, /AFK is unavailable/);
  assert.match(fallbackHtml, /value="afk"><svg(?:(?!<\/button>)[\s\S])*?M9 1 1 16h4l4-8 4 8h4z(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with AFK<\/button>/);
  assert.match(fallbackHtml, /value="google">Continue with Example SSO<\/button>/);
  assert.equal(oidcCalls, 1);

  // Identity client fallback chooser also preserves distinct AFK and Example SSO labels.
  const idFallback = randomSecret(), idVerifier = randomSecret();
  await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: idFallback, code_challenge: await digest(idVerifier), name: "Link CLI", client_id: "monoid-link", nonce: randomSecret() }),
  });
  const idFallbackPage = await h.fetch("/v1/auth/device/" + idFallback, { headers: { "accept-language": "en" } });
  assert.equal(idFallbackPage.status, 200);
  const idFallbackHtml = await idFallbackPage.text();
  assert.match(idFallbackHtml, /value="afk"><svg(?:(?!<\/button>)[\s\S])*?M9 1 1 16h4l4-8 4 8h4z(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with AFK<\/button>/);
  assert.match(idFallbackHtml, /value="google">Continue with Example SSO<\/button>/);

  // Double outage (AFK 503 and custom OIDC 503): failed OIDC discovery is not cached, so this strictly verifies
  // renderDevicePage does not fetch custom OIDC before choosePage falls back (strictly 1 call, never 2).
  let bothFailOidcCalls = 0;
  const bothFail = await harness({
    afk: true,
    afkPrimary: true,
    oidc: true,
    afkDiscovery: () => 503,
    oidcDiscovery: () => {
      bothFailOidcCalls++;
      return 503;
    },
  });
  t.after(() => bothFail.close());
  const bothId = randomSecret(), bothVerifier = randomSecret();
  await bothFail.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: bothId, code_challenge: await digest(bothVerifier), name: "Double Outage CLI" }),
  });
  const bothPage = await bothFail.fetch("/v1/auth/device/" + bothId, { headers: { "accept-language": "en" } });
  assert.equal(bothPage.status, 200);
  const bothHtml = await bothPage.text();
  assert.match(bothHtml, /AFK is unavailable/);
  assert.match(bothHtml, /value="afk"><svg(?:(?!<\/button>)[\s\S])*?M9 1 1 16h4l4-8 4 8h4z(?:(?!<\/button>)[\s\S])*?<\/svg>Continue with AFK<\/button>/);
  assert.match(bothHtml, new RegExp(`href="/v1/auth/login/${bothId}">Continue with Example SSO</a>`));
  assert.equal(bothFailOidcCalls, 1);
});

test("AFK-only choosePage refreshes CSP afkOrigin after discovery recovers", async t => {
  let afkStatus = 503;
  const h = await harness({ afk: true, afkPrimary: true, noGoogle: true, afkDiscovery: () => afkStatus });
  t.after(() => h.close());
  const { response } = await start(h, "google", { "accept-language": "en" });
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.headers.get("content-security-policy")!, /https:\/\/afk\.example\.test/);
  const post = await chooser(h, response);
  const stillDown = await post("afk");
  assert.equal(stillDown.status, 200);
  assert.match(await stillDown.text(), /AFK is unavailable/);

  await h.afk.advance(31);
  afkStatus = 200;
  const refreshed = await post("afk");
  assert.equal(refreshed.status, 200);
  assert.match(refreshed.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/afk\.example\.test/);
  const redirected = await post("afk");
  assert.equal(redirected.status, 302);
  assert.equal(new URL(redirected.headers.get("location")!).origin, "https://afk.example.test");
});

test("choosePage CSP form-action includes non-device redirect origins without duplicates", async t => {
  const h = await harness({ afk: true, loginLimitTimes: 16 });
  t.after(() => h.close());
  const formActionTokens = (res: Awaited<ReturnType<Cloud["fetch"]>>) => {
    const csp = res.headers.get("content-security-policy") ?? "";
    const match = /(?:^|;\s*)form-action ([^;]+)/.exec(csp);
    assert.ok(match, `expected form-action in CSP: ${csp}`);
    return match[1]!.trim().split(/\s+/);
  };
  const startWith = async (redirectUri: string, extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({
      state: randomSecret(),
      redirect_uri: redirectUri,
      code_challenge: await digest(randomSecret()),
      code_challenge_method: "S256",
      ...extra,
    });
    const res = await h.fetch(`/v1/auth/google/start?${query}`, { redirect: "manual" });
    assert.equal(res.status, 200, `expected choosePage for ${redirectUri}`);
    await res.body?.cancel();
    return formActionTokens(res);
  };

  // Cross-origin web callbacks (beta and org consoles) include both AFK and callback origins.
  const betaTokens = await startWith(`${h.betaOrigin}/auth/callback`);
  assert.deepEqual(betaTokens, ["'self'", "https://accounts.google.com", "https://afk.example.test", h.betaOrigin]);
  const orgTokens = await startWith("https://org.relay.example/auth/callback");
  assert.deepEqual(orgTokens, ["'self'", "https://accounts.google.com", "https://afk.example.test", "https://org.relay.example"]);

  // Native custom scheme callback.
  const appTokens = await startWith("monoid://auth/callback");
  assert.deepEqual(appTokens, ["'self'", "https://accounts.google.com", "https://afk.example.test", "monoid:"]);

  // CLI loopback callback.
  const loopbackTokens = await startWith("http://127.0.0.1:32145/oauth/callback");
  assert.deepEqual(loopbackTokens, ["'self'", "https://accounts.google.com", "https://afk.example.test", "http://127.0.0.1:32145"]);

  // Same-origin callback is already covered by 'self' and must not duplicate PUBLIC_ORIGIN.
  const sameOriginTokens = await startWith(`${h.origin}/auth/callback`);
  assert.deepEqual(sameOriginTokens, ["'self'", "https://accounts.google.com", "https://afk.example.test"]);

  // Device authorization flow has no external return redirect.
  const devId = randomSecret();
  const started = await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: devId, code_challenge: await digest(randomSecret()), name: "CLI" }),
  });
  assert.equal(started.status, 200);
  const devPage = await h.fetch(`/v1/auth/device/${devId}`);
  assert.equal(devPage.status, 200);
  await devPage.body?.cancel();
  assert.deepEqual(formActionTokens(devPage), ["'self'", "https://accounts.google.com", "https://afk.example.test"]);

  // Third-party identity client (identityPage branch) includes both AFK origin and custom scheme.
  const identityTokens = await startWith("monoidlink://auth/callback", {
    client_id: "monoid-link",
    nonce: randomSecret(),
  });
  assert.deepEqual(identityTokens, ["'self'", "https://accounts.google.com", "https://afk.example.test", "monoidlink:"]);
});
