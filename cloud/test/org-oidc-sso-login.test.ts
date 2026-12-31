import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import { harness, NOW_MS } from "./harness.ts";

type H = Awaited<ReturnType<typeof harness>>;

const ORG_ID = "org_01J00000000000000000000001";
const ISSUER = "https://sso.acme.example";
const CLIENT_ID = "monoid-acme-login";
const CLIENT_SECRET = "acme-login-secret";
const DOMAIN = "acme.example";

// (one key for all of these: a Worker that a later test takes over holds the provider's keys still)
let idpKeys: ReturnType<typeof generateKeyPair> | undefined;

async function makeIdp() {
  const pair = await (idpKeys ??= generateKeyPair("RS256", { extractable: true }));
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "acme-k1", alg: "RS256", use: "sig" };
  const issued = new Map<string, { nonce: string; challenge: string; sub: string; email?: string; redirectUri: string }>();

  const push: NonNullable<Parameters<typeof harness>[0]>["push"] = async (req) => {
    const url = new URL(req.url);
    if (url.href === `${ISSUER}/.well-known/openid-configuration`) {
      return {
        status: 200,
        body: JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth2/authorize`,
          token_endpoint: `${ISSUER}/oauth2/token`,
          jwks_uri: `${ISSUER}/oauth2/jwks`,
        }),
      };
    }
    if (url.href === `${ISSUER}/oauth2/jwks`) {
      return { status: 200, body: JSON.stringify({ keys: [jwk] }) };
    }
    if (url.href === `${ISSUER}/oauth2/token`) {
      const form = new URLSearchParams(new TextDecoder().decode(req.body));
      const code = form.get("code") ?? "";
      const entry = issued.get(code);
      issued.delete(code);
      const redirectUri = form.get("redirect_uri") ?? "";
      const codeVerifier = form.get("code_verifier") ?? "";
      if (!entry || redirectUri !== entry.redirectUri || (await digest(codeVerifier)) !== entry.challenge) {
        return { status: 401, body: JSON.stringify({ error: "invalid_grant" }) };
      }
      const now = Math.floor(NOW_MS / 1000);
      const idToken = await new SignJWT({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: entry.sub,
        nonce: entry.nonce,
        email_verified: true,
        ...(entry.email ? { email: entry.email } : {}),
      })
        .setProtectedHeader({ alg: "RS256", kid: "acme-k1", typ: "JWT" })
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(pair.privateKey);
      return {
        status: 200,
        body: JSON.stringify({ id_token: idToken, token_type: "Bearer" }),
      };
    }
    return { status: 404, body: "not found" };
  };

  function issueCode(authLocation: string, sub: string, email?: string) {
    const authUrl = new URL(authLocation);
    assert.equal(authUrl.origin, ISSUER);
    const code = randomSecret();
    issued.set(code, {
      nonce: authUrl.searchParams.get("nonce")!,
      challenge: authUrl.searchParams.get("code_challenge")!,
      sub,
      email,
      redirectUri: authUrl.searchParams.get("redirect_uri")!,
    });
    return { code, state: authUrl.searchParams.get("state")!, redirectUri: authUrl.searchParams.get("redirect_uri")! };
  }

  return { push, issueCode };
}

function ssoConfig() {
  return {
    org: ORG_ID,
    orgName: "Acme Robotics",
    label: "Acme SSO",
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    authMethod: "client_secret_basic" as const,
    gen: 1,
    domains: [DOMAIN],
  };
}

async function startWeb(h: H, ip: string, extraQuery: Record<string, string> = {}, origin?: string) {
  const verifier = randomSecret();
  const state = randomSecret();
  const callback = `${origin ?? h.origin}/auth/callback`;
  const query = new URLSearchParams({
    state,
    redirect_uri: callback,
    code_challenge: await digest(verifier),
    code_challenge_method: "S256",
    name: "Acme Browser",
    ...extraQuery,
  });
  const res = await h.fetch(`/v1/auth/google/start?${query}`, {
    redirect: "manual",
    headers: { "cf-connecting-ip": ip },
  });
  return { res, verifier, state, callback };
}

function cookiePair(res: { headers: { get(name: string): string | null } }): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

function codeFor(h: H, to: string): string {
  const mail = h.mails.filter((m) => m.to === to).at(-1);
  assert.ok(mail, `expected mail to ${to}`);
  const m = /\b(\d{3}) (\d{3})\b/.exec(mail.text);
  assert.ok(m, `expected grouped 6-digit code in ${mail.text}`);
  return m[1]! + m[2]!;
}

function postForm(h: H, loginId: string, ip: string, cookie: string, fields: Record<string, string>, origin?: string) {
  const csrf = cookie.split("=")[1]!;
  const base = origin ?? h.origin;
  return h.fetch(`/v1/auth/login/${loginId}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: base,
      cookie,
      "cf-connecting-ip": ip,
    },
    body: new URLSearchParams({ csrf, ...fields }).toString(),
  });
}

test("openCore / NO_ENTERPRISE keeps org SSO routes 404, button hidden, and global rate limit active", async () => {
  const h = await harness({ openCore: true, mail: true });
  try {
    assert.equal((await h.fetch(`/v1/auth/sso/${ORG_ID}/login`, { redirect: "manual" })).status, 404);
    assert.equal((await h.fetch(`/v1/auth/sso/login/callback?state=${randomSecret()}`, { redirect: "manual" })).status, 404);
    assert.equal((await h.fetch(`/v1/auth/login/${randomSecret()}/sso`, { redirect: "manual" })).status, 404);

    const started = await startWeb(h, "10.9.0.1", { org: ORG_ID });
    assert.equal(started.res.status, 200);
    assert.doesNotMatch(await started.res.text(), /value="org-sso-page"/);

    for (let i = 0; i < 9; i++) {
      assert.equal((await startWeb(h, "10.9.0.1", { org: ORG_ID })).res.status, 200);
    }
    assert.equal((await startWeb(h, "10.9.0.1", { org: ORG_ID })).res.status, 429);
  } finally {
    await h.close();
  }
});

test("email discovery uses GET confirmation page (no POST 302 to IdP), supports back-button retry, and omits EmailProof on bound login", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-lin`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "lin-sub", email: "lin@acme.example", name: "Lin", picture: "" },
        },
      },
    });

    const started = await startWeb(h, "10.1.0.1");
    assert.equal(started.res.status, 200);
    const chooseHtml = await started.res.text();
    assert.match(chooseHtml, /value="org-sso-page"/);
    const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(chooseHtml)![1]!;
    const cookie = cookiePair(started.res);

    const emailPage = await postForm(h, id, "10.1.0.1", cookie, { via: "org-sso-page" });
    assert.equal(emailPage.status, 200);
    assert.match(await emailPage.text(), /name="via" value="org-sso"/);

    // Must return 200 HTML confirmation page with top-level GET link (never 302 to IdP from POST).
    const cont = await postForm(h, id, "10.1.0.1", cookie, { via: "org-sso", email: "lin@acme.example" });
    assert.equal(cont.status, 200);
    const contHtml = await cont.text();
    assert.match(contHtml, new RegExp(`href="/v1/auth/login/${id}/sso"`));
    assert.match(contHtml, /Acme Robotics/);
    assert.match(contHtml, /lin@acme\.example/);

    // Top-level GET redirect to IdP (twice to verify back-button retry works before callback consumes).
    const go1 = await h.fetch(`/v1/auth/login/${id}/sso`, { redirect: "manual", headers: { cookie } });
    assert.equal(go1.status, 302);
    const go2 = await h.fetch(`/v1/auth/login/${id}/sso`, { redirect: "manual", headers: { cookie } });
    assert.equal(go2.status, 302);
    const { code, state, redirectUri } = idp.issueCode(go2.headers.get("location")!, "oidc-lin", "spoofed@other.example");
    assert.equal(redirectUri, `${h.origin}/v1/auth/sso/callback`);

    const cb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state, code })}`, { redirect: "manual", headers: { cookie } });
    assert.equal(cb.status, 302);
    const finishUrl = new URL(cb.headers.get("location")!);
    assert.equal(finishUrl.pathname, "/auth/callback");
    assert.equal(finishUrl.searchParams.get("state"), started.state);

    // Replayed callback is rejected.
    const replay = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state, code })}`, { redirect: "manual", headers: { cookie } });
    assert.equal(replay.status, 302);
    assert.match(replay.headers.get("location")!, /error=sso_expired/);

    const tokRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: finishUrl.searchParams.get("code"), code_verifier: started.verifier, redirect_uri: started.callback }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = (await tokRes.json()) as Tokens;
    assert.equal(tokens.subject, "lin-sub");
    assert.equal(tokens.email, "lin@acme.example");

    const finalizes = await dir.takeOrgSsoFinalizes();
    assert.equal(finalizes.length, 1);
    assert.equal(finalizes[0]!.org, ORG_ID);
    assert.equal(finalizes[0]!.sub, "lin-sub");
    assert.equal(finalizes[0]!.sid, tokens.session_id);
    assert.equal(finalizes[0]!.linkFirstTime, false);
    assert.equal(await dir.signInProof("lin-sub"), undefined);
  } finally {
    await h.close();
  }
});

test("direct org link redirects to IdP, /v1/auth/sso/:org/login preserves safe return_to, and corporate NAT bucket isolates real orgs from fake orgs", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({ enabled: true, configs: [ssoConfig()] });

    const r1 = await h.fetch(`/v1/auth/sso/${ORG_ID}/login?return_to=${encodeURIComponent("/o/ws1/st1")}`, { redirect: "manual" });
    assert.equal(r1.status, 302);
    assert.equal(r1.headers.get("location"), `${h.origin}/login?org=${ORG_ID}&return_to=%2Fo%2Fws1%2Fst1`);
    const r2 = await h.fetch(`/v1/auth/sso/${ORG_ID}/login?return_to=${encodeURIComponent("//evil.example/x")}`, { redirect: "manual" });
    assert.equal(r2.status, 302);
    assert.equal(r2.headers.get("location"), `${h.origin}/login?org=${ORG_ID}`);

    for (let i = 0; i < 15; i++) {
      const s = await startWeb(h, "203.0.113.10", { org: ORG_ID });
      assert.equal(s.res.status, 302, `attempt ${i + 1} should redirect straight to IdP`);
      assert.equal(new URL(s.res.headers.get("location")!).origin, ISSUER);
    }

    const fakeOrg = "org_01J00000000000000000000099";
    for (let i = 0; i < 10; i++) {
      const s = await startWeb(h, "203.0.113.10", { org: fakeOrg });
      assert.equal(s.res.status, 200);
      assert.match(await s.res.text(), /value="org-sso-page"/);
    }
    assert.equal((await startWeb(h, "203.0.113.10", { org: fakeOrg })).res.status, 429);
  } finally {
    await h.close();
  }
});

test("first-time OTP linking works for invited Day-1 user and refuses non-company domain", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-new`]: {
          status: "not_linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          domains: [DOMAIN],
          hintEmail: "day1@acme.example",
        },
      },
      candidates: {
        "day1@acme.example": { ok: true, existing: false, targetEmail: "day1@acme.example" },
      },
    });

    const started = await startWeb(h, "10.2.0.1", { org: ORG_ID });
    assert.equal(started.res.status, 302);
    const cookie = cookiePair(started.res);
    const { code, state } = idp.issueCode(started.res.headers.get("location")!, "oidc-new", "day1@acme.example");

    const cb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state, code })}`, { redirect: "manual", headers: { cookie } });
    assert.equal(cb.status, 303);
    assert.equal(cb.headers.get("location"), `/v1/auth/login/${state}`);
    assert.equal(cb.headers.get("cache-control"), "no-store");
    assert.equal(cb.headers.get("referrer-policy"), "no-referrer");

    // Refreshing the PRG GET URL repeatedly renders the binding page with prefilled email.
    for (let i = 0; i < 2; i++) {
      const linkGet = await h.fetch(`/v1/auth/login/${state}`, { headers: { cookie } });
      assert.equal(linkGet.status, 200);
      assert.match(linkGet.headers.get("content-security-policy") ?? "", /form-action 'self'/);
      const linkHtml = await linkGet.text();
      assert.match(linkHtml, /name="via" value="org-sso-link-send"/);
      assert.match(linkHtml, /value="day1@acme\.example"/);
    }

    const badDom = await postForm(h, state, "10.2.0.1", cookie, { via: "org-sso-link-send", email: "user@gmail.com" });
    assert.equal(badDom.status, 200);
    assert.equal(h.mails.length, 0);

    const sent = await postForm(h, state, "10.2.0.1", cookie, { via: "org-sso-link-send", email: "day1@acme.example" });
    assert.equal(sent.status, 200);
    assert.equal(h.mails.length, 1);
    assert.match(h.mails[0]!.subject, /Acme Robotics/);

    const otp = codeFor(h, "day1@acme.example");
    const wrongOtp = otp === "000000" ? "111111" : "000000";
    const wrongRes = await postForm(h, state, "10.2.0.1", cookie, { via: "code", code: wrongOtp });
    assert.equal(wrongRes.status, 200);
    assert.match(await wrongRes.text(), /name="via" value="code"/);
    const resendTooSoon = await postForm(h, state, "10.2.0.1", cookie, { via: "resend" });
    assert.equal(resendTooSoon.status, 200);
    const verified = await postForm(h, state, "10.2.0.1", cookie, { via: "code", code: otp });
    assert.equal(verified.status, 302);
    const finishUrl = new URL(verified.headers.get("location")!);

    const tokRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: finishUrl.searchParams.get("code"), code_verifier: started.verifier, redirect_uri: started.callback }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = (await tokRes.json()) as Tokens;
    assert.equal(tokens.subject, `em-${(await digest("day1@acme.example")).slice(0, 32)}`);
    const finalizes = await dir.takeOrgSsoFinalizes();
    assert.equal(finalizes.length, 1);
    assert.equal(finalizes[0]!.linkFirstTime, true);
    assert.equal(await dir.signInProof(tokens.subject), "code");
  } finally {
    await h.close();
  }
});

test("finalizeOrgSsoLogin failure discards created session and returns 401 on both exchange and pollDevice", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-lin`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "lin-revoked", email: "lin@acme.example", name: "Lin", picture: "" },
        },
      },
      finalizeResult: { ok: false, code: "member_suspended" },
    });

    const started = await startWeb(h, "10.3.0.1", { org: ORG_ID });
    const cookie = cookiePair(started.res);
    const { code, state } = idp.issueCode(started.res.headers.get("location")!, "oidc-lin");
    const cb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state, code })}`, { redirect: "manual", headers: { cookie } });
    const finishUrl = new URL(cb.headers.get("location")!);
    const tokRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: finishUrl.searchParams.get("code"), code_verifier: started.verifier, redirect_uri: started.callback }),
    });
    assert.equal(tokRes.status, 401);
    assert.equal(((await tokRes.json()) as { error: string }).error, "member_suspended");
    const acct = await h.object("ACCOUNTS", "lin-revoked");
    const sessions = (await acct.statistics()).account ?? [];
    assert.equal(sessions.length, 0, "discarded session must not remain active");

    const devId = randomSecret();
    const devVerifier = randomSecret();
    const devStart = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.3.0.2" },
      body: JSON.stringify({ id: devId, code_challenge: await digest(devVerifier), name: "CLI" }),
    });
    assert.equal(devStart.status, 200);
    const devPage = await h.fetch(`/v1/auth/device/${devId}`, { headers: { "cf-connecting-ip": "10.3.0.2" } });
    assert.equal(devPage.status, 200);
    const devCookie = cookiePair(devPage);
    assert.match(await devPage.text(), /value="org-sso-page"/);
    await postForm(h, devId, "10.3.0.2", devCookie, { via: "org-sso-page" });
    const devCont = await postForm(h, devId, "10.3.0.2", devCookie, { via: "org-sso", email: "lin@acme.example" });
    assert.equal(devCont.status, 200);
    const devGo = await h.fetch(`/v1/auth/login/${devId}/sso`, { redirect: "manual", headers: { cookie: devCookie } });
    assert.equal(devGo.status, 302);
    const devIssued = idp.issueCode(devGo.headers.get("location")!, "oidc-lin");
    const devCb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: devIssued.state, code: devIssued.code })}`, {
      redirect: "manual",
      headers: { cookie: devCookie },
    });
    assert.equal(devCb.status, 302);
    assert.match(devCb.headers.get("location")!, /\/v1\/auth\/device\/complete/);

    const poll1 = await h.fetch("/v1/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: devId, code_verifier: devVerifier }),
    });
    assert.equal(poll1.status, 401);
    const poll2 = await h.fetch("/v1/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: devId, code_verifier: devVerifier }),
    });
    assert.equal(poll2.status, 403, "attempt should be cancelled after failed finalize");
  } finally {
    await h.close();
  }
});

test("guest origin callback forwards cleanly to /v1/auth/sso/login/callback and identityClient hides/refuses org SSO", async () => {
  const idp = await makeIdp();
  const guestOrigin = "https://guest.example.test";
  const forwardSecret = "f".repeat(48);
  const h = await harness({
    ssoEnabled: true,
    mail: true,
    push: idp.push,
    guests: [{ origin: guestOrigin }],
    forwardSecret,
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-guest`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "guest-sub", email: "g@acme.example", name: "Guest User", picture: "" },
        },
      },
    });

    const verifier = randomSecret();
    const state = randomSecret();
    const callback = `${guestOrigin}/auth/callback`;
    const query = new URLSearchParams({
      state,
      redirect_uri: callback,
      code_challenge: await digest(verifier),
      code_challenge_method: "S256",
      name: "Guest Web",
      org: ORG_ID,
    });
    const start = await h.fetch(`/v1/auth/google/start?${query}`, {
      redirect: "manual",
      headers: {
        "cf-connecting-ip": "10.4.0.1",
        "x-stillfail-forwarded-origin": guestOrigin,
        "x-stillfail-forwarded-for": "10.4.0.1",
        "x-stillfail-forward-secret": forwardSecret,
      },
    });
    assert.equal(start.status, 302);
    const cookie = cookiePair(start);
    const { code, state: ssoState, redirectUri } = idp.issueCode(start.headers.get("location")!, "oidc-guest");
    assert.equal(redirectUri, `${h.origin}/v1/auth/sso/callback`, "must always use canonical callback URI");

    const canonCb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: ssoState, code, iss: ISSUER })}`, { redirect: "manual" });
    assert.equal(canonCb.status, 302);
    assert.equal(canonCb.headers.get("cache-control"), "no-store");
    assert.equal(canonCb.headers.get("referrer-policy"), "no-referrer");
    const fwdUrl = new URL(canonCb.headers.get("location")!);
    assert.equal(fwdUrl.origin, guestOrigin);
    assert.equal(fwdUrl.pathname, "/v1/auth/sso/login/callback");
    assert.equal(fwdUrl.searchParams.get("iss"), ISSUER);

    const guestCb = await h.fetch(`${fwdUrl.pathname}${fwdUrl.search}`, {
      redirect: "manual",
      headers: {
        cookie,
        "x-stillfail-forwarded-origin": guestOrigin,
        "x-stillfail-forwarded-for": "10.4.0.1",
        "x-stillfail-forward-secret": forwardSecret,
      },
    });
    assert.equal(guestCb.status, 302);
    const finishUrl = new URL(guestCb.headers.get("location")!);
    assert.equal(finishUrl.origin, guestOrigin);
    assert.equal(finishUrl.pathname, "/auth/callback");

    // identityClient hides and refuses org SSO across entrypoints.
    const idBad = await h.fetch("/v1/auth/google/start?" + new URLSearchParams({
      client_id: "monoid-link",
      nonce: randomSecret(),
      state: randomSecret(),
      redirect_uri: "monoidlink://auth/callback",
      code_challenge: await digest(randomSecret()),
      code_challenge_method: "S256",
      org: ORG_ID,
    }), { redirect: "manual", headers: { "cf-connecting-ip": "10.4.0.2" } });
    assert.equal(idBad.status, 400);

    const idOk = await h.fetch("/v1/auth/google/start?" + new URLSearchParams({
      client_id: "monoid-link",
      nonce: randomSecret(),
      state: randomSecret(),
      redirect_uri: "monoidlink://auth/callback",
      code_challenge: await digest(randomSecret()),
      code_challenge_method: "S256",
    }), { redirect: "manual", headers: { "cf-connecting-ip": "10.4.0.2" } });
    assert.equal(idOk.status, 200);
    const idHtml = await idOk.text();
    assert.doesNotMatch(idHtml, /value="org-sso-page"/);
    const idLogin = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(idHtml)![1]!;
    const idCookie = cookiePair(idOk);
    const idPost = await postForm(h, idLogin, "10.4.0.2", idCookie, { via: "org-sso", email: "lin@acme.example" });
    assert.equal(idPost.status, 200);
    assert.doesNotMatch(await idPost.text(), /href="\/v1\/auth\/login\//);
  } finally {
    await h.close();
  }
});

test("not_linked without mail falls back cleanly to choosePage, and refused IdP keeps cookie intact", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-nomail`]: {
          status: "not_linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          domains: [DOMAIN],
        },
        [`${ORG_ID}\0${ISSUER}\0oidc-refused`]: {
          status: "refused",
          code: "domain_not_allowed",
        },
      },
    });

    const s1 = await startWeb(h, "10.5.0.1", { org: ORG_ID });
    assert.equal(s1.res.status, 302);
    const c1 = cookiePair(s1.res);
    const i1 = idp.issueCode(s1.res.headers.get("location")!, "oidc-nomail");
    const cb1 = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: i1.state, code: i1.code })}`, { redirect: "manual", headers: { cookie: c1 } });
    assert.equal(cb1.status, 200);
    const html1 = await cb1.text();
    assert.match(html1, /value="org-sso-page"/);
    assert.match(html1, /邮件验证/);

    const s2 = await startWeb(h, "10.5.0.2", { org: ORG_ID });
    assert.equal(s2.res.status, 302);
    const c2 = cookiePair(s2.res);
    const i2 = idp.issueCode(s2.res.headers.get("location")!, "oidc-refused");
    const cb2 = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: i2.state, code: i2.code })}`, { redirect: "manual", headers: { cookie: c2 } });
    assert.equal(cb2.status, 200);
    const html2 = await cb2.text();
    assert.match(html2, /value="org-sso-page"/);
    assert.match(html2, /认证域名/);
    assert.match(cb2.headers.get("location") ?? "", /^$/);
    assert.ok(cookiePair(cb2).length > 0, "browser cookie must stay set for fallback sign-in");
  } finally {
    await h.close();
  }
});

test("R2: hasOrgSsoLogin fail-open, finalizeThrow discards session, custom scopes forwarded, 61st real org login 429, CSP form-action, and orgSsoStarted switching", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const customCfg = { ...ssoConfig(), scopes: "openid profile email offline_access" };
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [customCfg],
      hasOrgSsoThrow: true,
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-throw`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "throw-sub", email: "throw@acme.example", name: "Throw", picture: "" },
        },
        [`${ORG_ID}\0${ISSUER}\0oidc-hint`]: {
          status: "not_linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          domains: [DOMAIN],
        },
      },
      finalizeThrow: true,
    });

    // Fail-open when hasOrgSsoLogin() throws (rolling deploy skew).
    const sFailOpen = await startWeb(h, "10.6.0.1");
    assert.equal(sFailOpen.res.status, 200);
    assert.doesNotMatch(await sFailOpen.res.text(), /value="org-sso-page"/);

    // Clear throw, verify custom scopes + CSP + switching out of orgSsoStarted.
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [customCfg],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-throw`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "throw-sub", email: "throw@acme.example", name: "Throw", picture: "" },
        },
        [`${ORG_ID}\0${ISSUER}\0oidc-hint`]: {
          status: "not_linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          domains: [DOMAIN],
        },
      },
      finalizeThrow: true,
    });
    const sEmail = await startWeb(h, "10.6.0.2");
    const html0 = await sEmail.res.text();
    const id0 = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(html0)![1]!;
    const c0 = cookiePair(sEmail.res);
    const ep = await postForm(h, id0, "10.6.0.2", c0, { via: "org-sso-page" });
    assert.match(ep.headers.get("content-security-policy") ?? "", /form-action 'self'/);
    const cp = await postForm(h, id0, "10.6.0.2", c0, { via: "org-sso", email: "hint@acme.example" });
    assert.match(cp.headers.get("content-security-policy") ?? "", /form-action 'self'/);
    const go = await h.fetch(`/v1/auth/login/${id0}/sso`, { redirect: "manual", headers: { cookie: c0 } });
    assert.equal(go.status, 302);
    assert.equal(new URL(go.headers.get("location")!).searchParams.get("scope"), "openid profile email offline_access");

    // Back-button from IdP (phase === "started") allows switching to another method (e.g. org-sso-page or back).
    const switched = await postForm(h, id0, "10.6.0.2", c0, { via: "org-sso-page" });
    assert.equal(switched.status, 200);
    assert.match(await switched.text(), /name="via" value="org-sso"/);

    // Hint fallback uses saved.email when resolved.hintEmail is omitted.
    const sHint = await startWeb(h, "10.6.0.3");
    const idH = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(await sHint.res.text())![1]!;
    const cH = cookiePair(sHint.res);
    await postForm(h, idH, "10.6.0.3", cH, { via: "org-sso-page" });
    await postForm(h, idH, "10.6.0.3", cH, { via: "org-sso", email: "fallback@acme.example" });
    const goH = await h.fetch(`/v1/auth/login/${idH}/sso`, { redirect: "manual", headers: { cookie: cH } });
    const iH = idp.issueCode(goH.headers.get("location")!, "oidc-hint");
    const cbH = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: iH.state, code: iH.code })}`, { redirect: "manual", headers: { cookie: cH } });
    assert.equal(cbH.status, 303);
    const getH = await h.fetch(`/v1/auth/login/${idH}`, { headers: { cookie: cH } });
    assert.match(await getH.text(), /value="fallback@acme\.example"/);

    // finalizeThrow discards session and returns 401.
    const sThrow = await startWeb(h, "10.6.0.4", { org: ORG_ID });
    const cThrow = cookiePair(sThrow.res);
    const iThrow = idp.issueCode(sThrow.res.headers.get("location")!, "oidc-throw");
    const cbThrow = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: iThrow.state, code: iThrow.code })}`, { redirect: "manual", headers: { cookie: cThrow } });
    const fThrow = new URL(cbThrow.headers.get("location")!);
    const tThrow = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: fThrow.searchParams.get("code"), code_verifier: sThrow.verifier, redirect_uri: sThrow.callback }),
    });
    assert.equal(tThrow.status, 401);
    assert.equal(((await (await h.object("ACCOUNTS", "throw-sub")).statistics()).account ?? []).length, 0);

    // Real org 61st login within 1 minute hits 429.
    for (let i = 0; i < 60; i++) {
      assert.equal((await startWeb(h, "10.6.0.99", { org: ORG_ID })).res.status, 302, `attempt ${i + 1} should succeed`);
    }
    assert.equal((await startWeb(h, "10.6.0.99", { org: ORG_ID })).res.status, 429);
  } finally {
    await h.close();
  }
});

test("R2 P2-3: repeated fake ?org= probes from shared corporate IP do not starve real org one-step SSO login", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-nat`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "nat-sub", email: "nat@acme.example", name: "Nat User", picture: "" },
        },
      },
    });

    const sharedIp = "203.0.113.55";
    // Fire 70 fake ?org= probes (>15, triggering consumeLoginRate 429 and exceeding the old 60/min pre-lookup IP cap).
    for (let i = 0; i < 10; i++) {
      assert.equal((await startWeb(h, sharedIp, { org: "fake-org" })).res.status, 200);
    }
    for (let i = 0; i < 60; i++) {
      assert.equal((await startWeb(h, sharedIp, { org: "fake-org" })).res.status, 429);
    }

    // Real org one-step SSO login from the same corporate IP still succeeds end-to-end.
    const started = await startWeb(h, sharedIp, { org: ORG_ID });
    assert.equal(started.res.status, 302);
    assert.equal(new URL(started.res.headers.get("location")!).origin, ISSUER);
    const cookie = cookiePair(started.res);
    const { code, state } = idp.issueCode(started.res.headers.get("location")!, "oidc-nat");
    const cb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state, code })}`, {
      redirect: "manual",
      headers: { cookie },
    });
    assert.equal(cb.status, 302);
    const finishUrl = new URL(cb.headers.get("location")!);
    assert.equal(finishUrl.pathname, "/auth/callback");
    const tokRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: finishUrl.searchParams.get("code"),
        code_verifier: started.verifier,
        redirect_uri: started.callback,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = (await tokRes.json()) as Tokens;
    assert.equal(tokens.subject, "nat-sub");
  } finally {
    await h.close();
  }
});

test("one-step org SSO scopes onUserSignIn to target org (first-time link, relogin, and device poll) while normal login passes undefined", async () => {
  const idp = await makeIdp();
  const h = await harness({ ssoEnabled: true, mail: true, push: idp.push });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setOrgSsoLoginPolicy({
      enabled: true,
      configs: [ssoConfig()],
      resolve: {
        [`${ORG_ID}\0${ISSUER}\0oidc-first`]: {
          status: "not_linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          domains: [DOMAIN],
          hintEmail: "first@acme.example",
        },
        [`${ORG_ID}\0${ISSUER}\0oidc-bound`]: {
          status: "linked",
          org: ORG_ID,
          orgName: "Acme Robotics",
          label: "Acme SSO",
          identity: { sub: "bound-sub", email: "bound@acme.example", name: "Bound", picture: "" },
        },
      },
      candidates: {
        "first@acme.example": { ok: true, existing: false, targetEmail: "first@acme.example" },
      },
    });

    // (1) First-time OTP binding via one-step SSO (web exchange) scopes onUserSignIn to ORG_ID.
    const sFirst = await startWeb(h, "10.7.0.1", { org: ORG_ID });
    assert.equal(sFirst.res.status, 302);
    const cFirst = cookiePair(sFirst.res);
    const iFirst = idp.issueCode(sFirst.res.headers.get("location")!, "oidc-first", "first@acme.example");
    const cbFirst = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: iFirst.state, code: iFirst.code })}`, {
      redirect: "manual",
      headers: { cookie: cFirst },
    });
    assert.equal(cbFirst.status, 303);
    const sentFirst = await postForm(h, iFirst.state, "10.7.0.1", cFirst, { via: "org-sso-link-send", email: "first@acme.example" });
    assert.equal(sentFirst.status, 200);
    const otpFirst = codeFor(h, "first@acme.example");
    const verFirst = await postForm(h, iFirst.state, "10.7.0.1", cFirst, { via: "code", code: otpFirst });
    assert.equal(verFirst.status, 302);
    const finFirst = new URL(verFirst.headers.get("location")!);
    const tokFirstRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: finFirst.searchParams.get("code"), code_verifier: sFirst.verifier, redirect_uri: sFirst.callback }),
    });
    assert.equal(tokFirstRes.status, 200);
    const tokFirst = (await tokFirstRes.json()) as Tokens;
    const recFirst = await dir.signInRecord(tokFirst.subject);
    assert.equal(recFirst.proof, "code");
    assert.equal(recFirst.onlyOrg, ORG_ID);

    // (2a) Already-linked one-step SSO relogin (web exchange) scopes onUserSignIn to ORG_ID.
    const sBound = await startWeb(h, "10.7.0.2", { org: ORG_ID });
    assert.equal(sBound.res.status, 302);
    const cBound = cookiePair(sBound.res);
    const iBound = idp.issueCode(sBound.res.headers.get("location")!, "oidc-bound");
    const cbBound = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: iBound.state, code: iBound.code })}`, {
      redirect: "manual",
      headers: { cookie: cBound },
    });
    assert.equal(cbBound.status, 302);
    const finBound = new URL(cbBound.headers.get("location")!);
    const tokBoundRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: finBound.searchParams.get("code"), code_verifier: sBound.verifier, redirect_uri: sBound.callback }),
    });
    assert.equal(tokBoundRes.status, 200);
    const recBound = await dir.signInRecord("bound-sub");
    assert.equal(recBound.proof, undefined);
    assert.equal(recBound.onlyOrg, ORG_ID);

    // (2b) Already-linked one-step SSO relogin via device pollDevice() also scopes onUserSignIn to ORG_ID.
    const devId = randomSecret();
    const devVerifier = randomSecret();
    const devStart = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.7.0.3" },
      body: JSON.stringify({ id: devId, code_challenge: await digest(devVerifier), name: "CLI" }),
    });
    assert.equal(devStart.status, 200);
    const devPage = await h.fetch(`/v1/auth/device/${devId}`, { headers: { "cf-connecting-ip": "10.7.0.3" } });
    assert.equal(devPage.status, 200);
    const devCookie = cookiePair(devPage);
    await postForm(h, devId, "10.7.0.3", devCookie, { via: "org-sso-page" });
    await postForm(h, devId, "10.7.0.3", devCookie, { via: "org-sso", email: "bound@acme.example" });
    const devGo = await h.fetch(`/v1/auth/login/${devId}/sso`, { redirect: "manual", headers: { cookie: devCookie } });
    assert.equal(devGo.status, 302);
    const devIssued = idp.issueCode(devGo.headers.get("location")!, "oidc-bound");
    const devCb = await h.fetch(`/v1/auth/sso/callback?${new URLSearchParams({ state: devIssued.state, code: devIssued.code })}`, {
      redirect: "manual",
      headers: { cookie: devCookie },
    });
    assert.equal(devCb.status, 302);
    const devPoll = await h.fetch("/v1/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: devId, code_verifier: devVerifier }),
    });
    assert.equal(devPoll.status, 200);
    const recDev = await dir.signInRecord("bound-sub");
    assert.equal(recDev.proof, undefined);
    assert.equal(recDev.onlyOrg, ORG_ID);

    // (3) Normal email login (non-SSO) passes onlyOrg === undefined.
    const sEmail = await startWeb(h, "10.7.0.4");
    assert.equal(sEmail.res.status, 200);
    const htmlEmail = await sEmail.res.text();
    const idEmail = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(htmlEmail)![1]!;
    const cEmail = cookiePair(sEmail.res);
    const sendEmail = await postForm(h, idEmail, "10.7.0.4", cEmail, { via: "email", email: "plain@acme.example" });
    assert.equal(sendEmail.status, 200);
    const otpEmail = codeFor(h, "plain@acme.example");
    const verEmail = await postForm(h, idEmail, "10.7.0.4", cEmail, { via: "code", code: otpEmail });
    assert.equal(verEmail.status, 302);
    const finEmail = new URL(verEmail.headers.get("location")!);
    const tokEmailRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: finEmail.searchParams.get("code"), code_verifier: sEmail.verifier, redirect_uri: sEmail.callback }),
    });
    assert.equal(tokEmailRes.status, 200);
    const tokEmail = (await tokEmailRes.json()) as Tokens;
    const recEmail = await dir.signInRecord(tokEmail.subject);
    assert.equal(recEmail.proof, "code");
    assert.equal(recEmail.onlyOrg, undefined);
  } finally {
    await h.close();
  }
});
