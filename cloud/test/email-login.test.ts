import assert from "node:assert/strict";
import test from "node:test";
import { ulid } from "ulid";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import { harness } from "./harness.ts";

type H = Awaited<ReturnType<typeof harness>>;
type Answer = Awaited<ReturnType<H["fetch"]>>;

/** A browser signing in on the cloud's page: from an address of its own (the login rate limit is per address), with the attempt's cookie. */
async function browser(h: H, address: string, callback = "http://127.0.0.1:32145/oauth/callback", startHeaders: Record<string, string> = {}) {
  const verifier = randomSecret(),
    state = randomSecret();
  const query = new URLSearchParams({ state, redirect_uri: callback, code_challenge: await digest(verifier), code_challenge_method: "S256", name: "Pixel" });
  const start = await h.fetch("/v1/auth/google/start?" + query, { redirect: "manual", headers: { "cf-connecting-ip": address, ...startHeaders } });
  assert.equal(start.status, 200, "the page that asks how");
  const page = await start.text();
  const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(page)![1]!;
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;
  /** Sends a form of the page, as the browser does: `fields` with the csrf, its cookie, the page's origin. */
  const post = (fields: Record<string, string>, more: { cookie?: string; origin?: string; csrf?: string } = {}) =>
    h.fetch(`/v1/auth/login/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: more.origin ?? h.origin, cookie: more.cookie ?? cookie, "cf-connecting-ip": address },
      body: new URLSearchParams({ csrf: more.csrf ?? csrf, ...fields }).toString(),
    });
  /** The code given back to the client's callback traded for its tokens. */
  const exchange = async (finished: Answer) => {
    assert.equal(finished.status, 302);
    const location = new URL(finished.headers.get("location")!);
    assert.equal(finished.headers.get("location")!.split("?")[0], callback);
    assert.equal(location.searchParams.get("state"), state);
    const answer = await h.fetch("/v1/auth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: location.searchParams.get("code"), code_verifier: verifier, redirect_uri: callback }) });
    assert.equal(answer.status, 200);
    return (await answer.json()) as Tokens;
  };
  return { page, post, exchange };
}

/** The code in the last mail sent to `to`. */
function codeFor(h: H, to: string): string {
  const mail = h.mails.filter((m) => m.to === to).at(-1);
  assert.ok(mail, `a mail to ${to}`);
  const m = /\b(\d{3}) (\d{3})\b/.exec(mail.text);
  assert.ok(m, `the code in groups of three in ${JSON.stringify(mail.text)}`);
  return m[1]! + m[2]!;
}

/** A sign-in with an email from start to tokens. */
async function emailLogin(h: H, address: string, email: string): Promise<Tokens> {
  const b = await browser(h, address);
  assert.equal((await b.post({ via: "email", email })).status, 200);
  return b.exchange(await b.post({ via: "code", code: codeFor(h, email.trim().toLowerCase()) }));
}

/** A sign-in with Google, chosen on the page, as `sub` (whose email is sub@example.test: harness.ts). */
async function googleLogin(h: H, address: string, sub: string): Promise<Tokens> {
  const b = await browser(h, address);
  const gone = await b.post({ via: "google" });
  assert.equal(gone.status, 302);
  const google = new URL(gone.headers.get("location")!);
  assert.equal(google.origin, "https://accounts.google.com");
  const code = randomSecret();
  h.codes.set(code, { nonce: google.searchParams.get("nonce")!, challenge: google.searchParams.get("code_challenge")!, sub });
  const callback = await h.fetch("/v1/auth/google/callback?" + new URLSearchParams({ state: google.searchParams.get("state")!, code }), { headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
  return b.exchange(callback);
}

test("an email signs up with a code sent to it, and signs in to the same account again", async () => {
  const h = await harness({ mail: true });
  try {
    const b = await browser(h, "10.1.0.1");
    assert.match(b.page, /name="via" value="google"/, "Google is still there");
    assert.match(b.page, /type="email"/);
    assert.match(b.page, /href="https:\/\/still\.fail\/(en\/)?terms"/, "signing in agrees to the terms, linked");
    assert.match(b.page, /href="https:\/\/still\.fail\/(en\/)?privacy"/);
    const sent = await b.post({ via: "email", email: " New.Person@Example.TEST " });
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /new\.person@example\.test/, "the code page says where it went");
    assert.match(sent.headers.get("content-security-policy")!, /form-action [^;]* http:\/\/127\.0\.0\.1:32145(;| )/, "its form may send the browser back to the client");
    assert.equal(h.mails.length, 1);
    assert.equal(h.mails[0]!.to, "new.person@example.test");
    assert.doesNotMatch(h.mails[0]!.subject, /\d{6}|\d{3} \d{3}/, "the code is not in the subject: lock screens show it");
    const code = codeFor(h, "new.person@example.test");
    const grouped = `${code.slice(0, 3)} ${code.slice(3)}`;
    assert.ok(h.mails[0]!.text.split("\n\n").includes(grouped), "the code on a line of its own, three and three");
    assert.match(h.mails[0]!.html, new RegExp(`>${grouped}</p>`), "the code shown three and three");
    assert.doesNotMatch(h.mails[0]!.text, /\b\d{6}\b/, "never as six digits run together");
    const wrong = await b.post({ via: "code", code: code === "000000" ? "111111" : "000000" });
    assert.equal(wrong.status, 200);
    assert.match(await wrong.text(), /4/, "how many tries are left");
    const tokens = await b.exchange(await b.post({ via: "code", code: code.slice(0, 3) + " " + code.slice(3) }));
    assert.equal(await h.signInProof(tokens.subject), "code");
    assert.equal(await (await h.object("ACCOUNTS", tokens.subject)).storedProof(), false);
    assert.equal(tokens.email, "new.person@example.test");
    assert.match(tokens.subject, /^em-[A-Za-z0-9_-]{32}$/);
    const me = await h.as(tokens)("GET", "/v1/me");
    assert.equal(me.status, 200, "an account like any other");
    const again = await emailLogin(h, "10.1.0.2", "new.person@example.test");
    assert.equal(again.subject, tokens.subject);
  } finally {
    await h.close();
  }
});

test("a sign-in keeps the language it began in, its pages and mail; one that ended offers to begin again where it began", async () => {
  const h = await harness({ mail: true });
  try {
    // Begun in English: the forms posted back name no language, and this browser's says Chinese.
    const b = await browser(h, "10.8.0.1", `${h.origin}/auth/callback`, { "accept-language": "en-US" });
    assert.match(b.page, /<html lang="en"/);
    assert.doesNotMatch(b.page, /password-page|使用密码登录|Sign in with a password/, "no password way where no account has one");
    const sent = await b.post({ via: "email", email: "lin@example.test" });
    const page = await sent.text();
    assert.match(page, /<html lang="en"/, "the code page in the language the sign-in began in");
    assert.match(page, /Enter the code/);
    assert.match(h.mails.at(-1)!.text, /code/i);
    assert.doesNotMatch(h.mails.at(-1)!.subject + h.mails.at(-1)!.text, /验证码/, "the mail too");
    // A password page asked for where there is none, or a password sent: the page that asks how, again.
    assert.doesNotMatch(await (await b.post({ via: "password-page" })).text(), /type="password"/);
    assert.doesNotMatch(await (await b.post({ via: "password", email: "lin@example.test", password: "correct horse battery" })).text(), /type="password"|Wrong email or password/);
    const code = codeFor(h, "lin@example.test"), other = code === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i++) await b.post({ via: "code", code: other });
    const ended = await (await b.post({ via: "code", code: other })).text();
    assert.match(ended, /Too many wrong codes/);
    assert.match(ended, new RegExp(`<a class="button" href="${h.origin.replace(/[.]/g, "\\.")}/login">Sign in again</a>`), "a way to begin again, on the page it began from");
    // An app's sign-in (its scheme, a loopback listener) begins again in the app: no link to a page.
    const app = await browser(h, "10.8.0.2");
    await app.post({ via: "email", email: "lin2@example.test" });
    const other2 = codeFor(h, "lin2@example.test") === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i++) await app.post({ via: "code", code: other2 });
    assert.doesNotMatch(await (await app.post({ via: "code", code: other2 })).text(), /class="button"/);
  } finally {
    await h.close();
  }
});

test("an app signs in with an email's code: the code page lets its form send the browser back to the app", async () => {
  const h = await harness({ mail: true });
  try {
    const b = await browser(h, "10.7.0.1", "stillfail://auth/callback");
    const sent = await b.post({ via: "email", email: "app@example.test" });
    assert.equal(sent.status, 200);
    // Browsers hold a form's redirect to form-action: without the app's scheme, the right code goes nowhere.
    assert.match(sent.headers.get("content-security-policy")!, /form-action 'self' https:\/\/accounts\.google\.com stillfail:;/);
    const tokens = await b.exchange(await b.post({ via: "code", code: codeFor(h, "app@example.test") }));
    assert.equal(tokens.email, "app@example.test");
  } finally {
    await h.close();
  }
});

test("an email and Google with the same address are one account, whichever came first", async () => {
  const h = await harness({ mail: true });
  try {
    const google = await googleLogin(h, "10.2.0.1", "carol");
    assert.equal(google.subject, "carol");
    const byEmail = await emailLogin(h, "10.2.0.2", "Carol@example.test");
    assert.equal(byEmail.subject, "carol", "the code to carol's email signs in to her Google account");
    assert.equal(byEmail.name, "Name of carol", "with its name");
    const first = await emailLogin(h, "10.2.0.3", "dave@example.test");
    assert.match(first.subject, /^em-/);
    const later = await googleLogin(h, "10.2.0.4", "dave");
    assert.equal(later.subject, first.subject, "Google with the email signed up with is that account");
    assert.equal(await h.signInProof(later.subject), undefined);
    assert.equal(later.name, "Name of dave");
    assert.equal((await emailLogin(h, "10.2.0.5", "dave@example.test")).subject, first.subject);
  } finally {
    await h.close();
  }
});

test("five wrong codes end a sign-in, an email gets five codes an hour, and only the browser that asked can use them", async () => {
  const h = await harness({ mail: true });
  try {
    const b = await browser(h, "10.3.0.1");
    await b.post({ via: "email", email: "eve@example.test" });
    const code = codeFor(h, "eve@example.test");
    // Another browser (no cookie, another csrf) or another site's form gets nowhere.
    assert.equal((await b.post({ via: "code", code }, { cookie: "" })).status, 400);
    assert.equal((await b.post({ via: "code", code }, { csrf: randomSecret() })).status, 400);
    assert.equal((await b.post({ via: "code", code }, { origin: "https://evil.example" })).status, 400);
    const other = code === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i++) assert.match(await (await b.post({ via: "code", code: other })).text(), /name="code"/);
    const ended = await (await b.post({ via: "code", code: other })).text();
    assert.doesNotMatch(ended, /name="code"/, "the fifth wrong one ends it");
    assert.equal((await b.post({ via: "code", code })).status, 200);
    assert.doesNotMatch(await (await b.post({ via: "code", code })).text(), /name="code"/, "the right one too, after");

    // Sent again at once: nothing sent (a few quick clicks would use up the email's codes), the page saying how long
    // until another may be and its link counting that down; the code sent still asked for.
    const c = await browser(h, "10.3.0.2");
    const first = await (await c.post({ via: "email", email: "frank@example.test" })).text();
    assert.match(first, /class="link wait" style="--w:60"/, "a code just sent: 重新发送 counts down");
    assert.doesNotMatch(first, /class="notice"/);
    const soon = await (await c.post({ via: "resend" })).text();
    assert.equal(h.mails.filter((m) => m.to === "frank@example.test").length, 1, "none sent again within a minute");
    assert.match(soon, /class="notice" role="status">[^<]*60/);
    assert.match(soon, /name="code"/);
    assert.equal((await c.post({ via: "code", code: codeFor(h, "frank@example.test") })).status, 302, "the code sent still works");
    // Five codes an hour to one email, from wherever they are asked.
    for (let i = 0; i < 4; i++) await (await browser(h, `10.3.1.${i}`)).post({ via: "email", email: "frank@example.test" });
    const d = await browser(h, "10.3.0.3");
    const limited = await (await d.post({ via: "email", email: "frank@example.test" })).text();
    assert.equal(h.mails.filter((m) => m.to === "frank@example.test").length, 5, "the sixth is not sent");
    assert.match(limited, /class="error"/);
    assert.match(limited, /type="email"/, "and the page still asks");
    // Not an email: asked again, nothing sent.
    const before = h.mails.length;
    assert.match(await (await d.post({ via: "email", email: "not an email" })).text(), /class="error"/);
    assert.match(await (await d.post({ via: "email", email: "a@b" })).text(), /class="error"/);
    assert.equal(h.mails.length, before);
    // Another email instead: back to the first page.
    const e = await browser(h, "10.3.0.4");
    await e.post({ via: "email", email: "gina@example.test" });
    assert.match(await (await e.post({ via: "back" })).text(), /type="email"/);
    assert.equal((await e.post({ via: "code", code: codeFor(h, "gina@example.test") })).status, 200, "the code page is gone with it");
  } finally {
    await h.close();
  }
});

test("a code that cannot be sent says so and leaves Google", async () => {
  const h = await harness({ mail: () => "E_SENDER_NOT_VERIFIED" });
  try {
    const b = await browser(h, "10.4.0.1");
    const page = await (await b.post({ via: "email", email: "hank@example.test" })).text();
    assert.match(page, /class="error"/);
    assert.match(page, /name="via" value="google"/);
    assert.equal((await b.post({ via: "google" })).status, 302);
  } finally {
    await h.close();
  }
});

test("a device signs in with an email's code: the mail names it", async () => {
  const h = await harness({ mail: true });
  try {
    const id = randomSecret(),
      verifier = randomSecret();
    const started = await h.fetch("/v1/auth/device", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "10.5.0.1" }, body: JSON.stringify({ id, code_challenge: await digest(verifier), name: "build-box" }) });
    assert.equal(started.status, 200);
    const { verification_uri } = (await started.json()) as { verification_uri: string };
    const page = await h.fetch(new URL(verification_uri).pathname, { headers: { "cf-connecting-ip": "10.5.0.1" } });
    const html = await page.text();
    assert.match(html, /build-box/);
    assert.match(html, /type="email"/);
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const post = (fields: Record<string, string>) =>
      h.fetch(`/v1/auth/login/${id}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.5.0.1" }, body: new URLSearchParams({ csrf: cookie.split("=")[1]!, ...fields }).toString() });
    const poll = () => h.fetch("/v1/auth/device/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, code_verifier: verifier }) });
    await post({ via: "email", email: "ivy@example.test" });
    assert.match(h.mails[0]!.text, /build-box/, "whoever reads the mail sees what it signs in");
    assert.equal((await poll()).status, 202);
    const done = await post({ via: "code", code: codeFor(h, "ivy@example.test") });
    assert.equal(done.status, 302);
    assert.equal(new URL(done.headers.get("location")!).pathname, "/v1/auth/device/complete");
    const tokens = (await (await poll()).json()) as Tokens;
    assert.equal(await h.signInProof(tokens.subject), "code");
    assert.equal(tokens.email, "ivy@example.test");
  } finally {
    await h.close();
  }
});

test("an app's browser sign-in ends on a page saying it is signed in, an Android app's with a link back to it", async () => {
  const h = await harness();
  try {
    const page = await h.fetch("/v1/auth/done", { headers: { "accept-language": "zh-CN" } });
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.match(text, /<h1>已登录<\/h1>/);
    assert.doesNotMatch(text, /intent:/, "no app named, no link");
    const android = await (await h.fetch("/v1/auth/done?app=fail.still.android", { headers: { "accept-language": "en" } })).text();
    assert.match(android, /<h1>Signed in<\/h1>/);
    assert.match(android, /href="intent:\/\/back#Intent;scheme=fail\.still\.android;package=fail\.still\.android;end"/);
    const odd = await (await h.fetch("/v1/auth/done?app=" + encodeURIComponent('x"><script>'))).text();
    assert.doesNotMatch(odd, /intent:|<script>/, "not a package: no link");
  } finally {
    await h.close();
  }
});

test("the sign-in page signs an account set up for it in with its password, a wrong one said so on the page", async () => {
  const h = await harness({ mail: true, reviewAccounts: JSON.stringify([{ email: "Review@Example.test", password: "correct horse battery", name: "App Review" }]) });
  try {
    const b = await browser(h, "10.9.0.1");
    assert.match(b.page, /name="via" value="password-page" formnovalidate/, "a link to the page that asks for a password inside the email form");
    assert.match(b.page, /scroll-margin-block:/, "inputs reserve bottom clearance above mobile keyboards");
    assert.match(b.page, /main:has\(input:focus\)\{padding-bottom:/, "mobile focus adds bottom scroll runway");
    const asked = await (await b.post({ via: "password-page", email: "review@example.test" })).text();
    assert.match(asked, /name="via" value="password"/);
    assert.match(asked, /name="email" value="review@example\.test"/, "email typed before switching carries over");
    assert.match(asked, /type="password"[^>]*autofocus/, "password field autofocuses when email is already filled");
    const wrong = await b.post({ via: "password", email: "review@example.test", password: "correct horse batter" });
    assert.equal(wrong.status, 200);
    const page = await wrong.text();
    assert.match(page, /邮箱或密码错误|Wrong email or password/);
    assert.match(page, /name="email" value="review@example.test"/, "what was typed kept");
    assert.match(await (await b.post({ via: "password", email: "someone@example.test", password: "correct horse battery" })).text(), /邮箱或密码错误|Wrong email or password/, "an email not set up");
    const right = await b.post({ via: "password", email: " Review@EXAMPLE.test ", password: "correct horse battery" });
    const tokens = await b.exchange(right);
    assert.equal(await h.signInProof(tokens.subject), undefined);
    assert.equal(tokens.email, "review@example.test");
    assert.match(tokens.subject, /^pw-[A-Za-z0-9_-]{32}$/, "the account /v1/auth/password signs in");
  } finally {
    await h.close();
  }
});

test("without a way to send mail, signing in goes straight to Google as before", async () => {
  const h = await harness();
  try {
    const flow = await h.begin("jill");
    assert.equal(flow.google.origin, "https://accounts.google.com");
    const id = randomSecret();
    const posted = await h.fetch(`/v1/auth/login/${id}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin }, body: "via=email&email=jill%40example.test" });
    assert.doesNotMatch(await posted.text(), /name="code"/);
    assert.equal(h.mails.length, 0);
  } finally {
    await h.close();
  }
});

test("monoid's cloud names monoid on its pages and in its mails, still.fail's hosts kept", async () => {
  const h = await harness({ mail: true, origin: "https://app.monoid.build" });
  try {
    const b = await browser(h, "10.1.0.9");
    assert.match(b.page, /<title>[^<]*monoid<\/title>/);
    assert.match(b.page, /href="https:\/\/monoid\.build\/(?:en\/)?terms"/, "monoid legal terms link");
    assert.match(b.page, /href="https:\/\/monoid\.build\/(?:en\/)?privacy"/, "monoid legal privacy link");
    assert.doesNotMatch(b.page, /(?<![\w./@-])still\.fail/, "no still.fail anywhere on monoid's sign-in page");
    assert.equal((await b.post({ via: "email", email: "a@example.test" })).status, 200);
    const mail = h.mails.at(-1)!;
    assert.equal(typeof mail.from === "string" ? mail.from : mail.from.name, "monoid");
    assert.match(mail.subject, /monoid/);
    assert.doesNotMatch(mail.subject + mail.text, /(?<![\w./@-])still\.fail/);
  } finally {
    await h.close();
  }
});

test("an address starts ten sign-ins a minute; a local cloud told LOGIN_LIMIT_TIMES allows that many times more", async () => {
  for (const times of [undefined, 3]) {
    const h = await harness(times === undefined ? {} : { loginLimitTimes: times });
    try {
      const start = async () => {
        const query = new URLSearchParams({ state: randomSecret(), redirect_uri: "http://127.0.0.1:32145/oauth/callback", code_challenge: await digest(randomSecret()), code_challenge_method: "S256" });
        return (await h.fetch("/v1/auth/google/start?" + query, { redirect: "manual", headers: { "cf-connecting-ip": "10.9.0.1" } })).status;
      };
      const allowed = 10 * (times ?? 1);
      const statuses: number[] = [];
      for (let i = 0; i <= allowed; i++) statuses.push(await start());
      assert.deepEqual([statuses.slice(0, allowed).every((s) => s !== 429), statuses[allowed]], [true, 429], `LOGIN_LIMIT_TIMES ${times}: ${statuses.join()}`);
    } finally {
      await h.close();
    }
  }
});

test("an OIDC discovery outage keeps the sign-in chooser usable, avoids duplicate fetches, reloads CSP cleanly on recovery, and completes callback/token exchange", async (t) => {
  const AUTH_ORIGIN = "https://auth.sso.example.test";
  let oidcStatus: number | "wrong-issuer" = 503;
  let discoveryFetches = 0;
  const withMail = await harness({
    oidc: true,
    mail: true,
    oidcAuthorizeOrigin: AUTH_ORIGIN,
    oidcDiscovery: () => {
      discoveryFetches++;
      return oidcStatus;
    },
  });
  t.after(() => withMail.close());

  // 1. Opening the chooser page during an OIDC discovery outage renders 200 with a same-origin reload link
  //    (no form POST button that would trigger a CSP-blocked cross-origin 302 if discovery recovers).
  const verifier1 = randomSecret();
  const query1 = new URLSearchParams({ state: randomSecret(), redirect_uri: "http://127.0.0.1:32145/oauth/callback", code_challenge: await digest(verifier1), code_challenge_method: "S256" });
  const start1 = await withMail.fetch("/v1/auth/google/start?" + query1, {
    redirect: "manual",
    headers: { "cf-connecting-ip": "10.10.0.1", "accept-language": "en" },
  });
  assert.equal(start1.status, 200);
  assert.equal(discoveryFetches, 1);
  assert.doesNotMatch(start1.headers.get("content-security-policy")!, /auth\.sso\.example\.test/);
  const html1 = await start1.text();
  const action1 = /action="(\/v1\/auth\/login\/[A-Za-z0-9_-]+)"/.exec(html1)![1]!;
  assert.match(html1, /Example SSO is unavailable/);
  assert.doesNotMatch(html1, /value="google"/);
  assert.match(html1, new RegExp(`href="${action1.replace(/\//g, "\\/")}"`));
  assert.match(html1, /type="email"/);
  const cookie1 = start1.headers.get("set-cookie")!.split(";")[0]!;
  const csrf1 = cookie1.split("=")[1]!;
  const post1 = (fields: Record<string, string>) =>
    withMail.fetch(action1, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: withMail.origin, cookie: cookie1, "cf-connecting-ip": "10.10.0.1", "accept-language": "en" },
      body: new URLSearchParams({ csrf: csrf1, ...fields }).toString(),
    });

  // 2. A raw POST for OIDC during the outage makes exactly ONE discovery fetch (reusing the failure for re-render)
  //    and leaves the attempt usable for fallback email login.
  const fetchesBeforePost = discoveryFetches;
  const failedOidc = await post1({ via: "google" });
  assert.equal(failedOidc.status, 200);
  assert.equal(discoveryFetches - fetchesBeforePost, 1, "failed POST must not re-fetch discovery during chooser render");
  const failedHtml = await failedOidc.text();
  assert.match(failedHtml, /Example SSO is unavailable/);
  assert.doesNotMatch(failedHtml, /value="google"/);
  assert.match(failedHtml, /type="email"/);

  // 3. The same login attempt can immediately continue and complete via email code.
  const sent = await post1({ via: "email", email: "fallback@example.test" });
  assert.equal(sent.status, 200);
  const done = await post1({ via: "code", code: codeFor(withMail, "fallback@example.test") });
  assert.equal(done.status, 302);
  const back = new URL(done.headers.get("location")!);
  const exchanged = await withMail.fetch("/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: back.searchParams.get("code"), code_verifier: verifier1, redirect_uri: "http://127.0.0.1:32145/oauth/callback" }),
  });
  assert.equal(exchanged.status, 200);
  assert.equal(((await exchanged.json()) as Tokens).email, "fallback@example.test");

  // 4. Start a second chooser during outage, let discovery recover, follow the same-origin reload link,
  //    verify form-action CSP includes the distinct authorize origin, and complete full callback + token exchange.
  const verifier2 = randomSecret();
  const query2 = new URLSearchParams({ state: randomSecret(), redirect_uri: "http://127.0.0.1:32145/oauth/callback", code_challenge: await digest(verifier2), code_challenge_method: "S256" });
  const start2 = await withMail.fetch("/v1/auth/google/start?" + query2, {
    redirect: "manual",
    headers: { "cf-connecting-ip": "10.10.0.3", "accept-language": "en" },
  });
  assert.equal(start2.status, 200);
  const html2 = await start2.text();
  const action2 = /action="(\/v1\/auth\/login\/[A-Za-z0-9_-]+)"/.exec(html2)![1]!;
  const cookie2 = start2.headers.get("set-cookie")!.split(";")[0]!;
  const csrf2 = cookie2.split("=")[1]!;
  assert.doesNotMatch(start2.headers.get("content-security-policy")!, /auth\.sso\.example\.test/);

  oidcStatus = 200;
  // Stale POST from the degraded page must NOT burn the attempt into `started` with a CSP-blocked 302.
  const stalePost = await withMail.fetch(action2, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: withMail.origin, cookie: cookie2, "cf-connecting-ip": "10.10.0.3", "accept-language": "en" },
    body: new URLSearchParams({ csrf: csrf2, via: "google" }).toString(),
  });
  assert.equal(stalePost.status, 200);
  assert.match(stalePost.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/auth\.sso\.example\.test/);
  assert.match(await stalePost.text(), /value="google"/);

  // Same-origin GET reload also refreshes the chooser with the distinct authorize origin in form-action.
  const reloaded = await withMail.fetch(action2, {
    headers: { cookie: cookie2, "cf-connecting-ip": "10.10.0.3", "accept-language": "en" },
  });
  assert.equal(reloaded.status, 200);
  assert.match(reloaded.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/auth\.sso\.example\.test/);
  assert.match(await reloaded.text(), /value="google"/);

  // Now submitting OIDC redirects to the distinct authorize origin, and full callback + token exchange succeed.
  const goOidc = await withMail.fetch(action2, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: withMail.origin, cookie: cookie2, "cf-connecting-ip": "10.10.0.3", "accept-language": "en" },
    body: new URLSearchParams({ csrf: csrf2, via: "google" }).toString(),
  });
  assert.equal(goOidc.status, 302);
  const authUrl = new URL(goOidc.headers.get("location")!);
  assert.equal(authUrl.origin, AUTH_ORIGIN);
  let pendingCookie = goOidc.headers.get("set-cookie")!.split(";")[0]!;

  // Opening an old retry link in another tab while redirected to the IdP must not clear the pending callback cookie.
  const staleRetryGet = await withMail.fetch(action2, {
    headers: { cookie: pendingCookie, "cf-connecting-ip": "10.10.0.3", "accept-language": "en" },
  });
  assert.equal(staleRetryGet.status, 200);
  const staleSetCookie = staleRetryGet.headers.get("set-cookie");
  assert.equal(staleSetCookie, null, "stale retry GET during pending callback must preserve login cookie");
  if (staleSetCookie && /Max-Age=0/i.test(staleSetCookie)) pendingCookie = "";

  const oidcCode = randomSecret();
  withMail.codes.set(oidcCode, {
    sub: "chooser-user",
    nonce: authUrl.searchParams.get("nonce")!,
    challenge: authUrl.searchParams.get("code_challenge")!,
  });
  const cb = await withMail.fetch("/v1/auth/google/callback?" + new URLSearchParams({ state: authUrl.searchParams.get("state")!, code: oidcCode }), {
    redirect: "manual",
    headers: { ...(pendingCookie ? { cookie: pendingCookie } : {}) },
  });
  assert.equal(cb.status, 302);
  const cbBack = new URL(cb.headers.get("location")!);
  const oidcTokens = await withMail.fetch("/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: cbBack.searchParams.get("code"), code_verifier: verifier2, redirect_uri: "http://127.0.0.1:32145/oauth/callback" }),
  });
  assert.equal(oidcTokens.status, 200);
  assert.equal(((await oidcTokens.json()) as Tokens).email, "chooseruser@sso.example.test");

  // 5. OIDC-only direct start returns 503, and device login renders a same-origin reload link on outage,
  //    does not burn state on stale POST, and completes full callback + device token exchange after reload.
  oidcStatus = 503;
  let deviceDiscoveryFetches = 0;
  const oidcOnly = await harness({
    oidc: true,
    oidcAuthorizeOrigin: AUTH_ORIGIN,
    oidcDiscovery: () => {
      deviceDiscoveryFetches++;
      return oidcStatus;
    },
  });
  t.after(() => oidcOnly.close());

  const query3 = new URLSearchParams({ state: randomSecret(), redirect_uri: "http://127.0.0.1:32145/oauth/callback", code_challenge: await digest(randomSecret()), code_challenge_method: "S256" });
  const direct = await oidcOnly.fetch("/v1/auth/google/start?" + query3, {
    redirect: "manual",
    headers: { "cf-connecting-ip": "10.10.0.2", "accept-language": "en" },
  });
  assert.equal(direct.status, 503);
  assert.equal(((await direct.json()) as { error: string }).error, "oidc_login_unavailable");

  const id = randomSecret();
  const devVerifier = randomSecret();
  const started = await oidcOnly.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "10.10.0.2" },
    body: JSON.stringify({ id, code_challenge: await digest(devVerifier), name: "sso-box" }),
  });
  assert.equal(started.status, 200);
  const { verification_uri } = (await started.json()) as { verification_uri: string };
  const path = new URL(verification_uri).pathname;
  const degradedDevice = await oidcOnly.fetch(path, { headers: { "cf-connecting-ip": "10.10.0.2", "accept-language": "en" } });
  assert.equal(degradedDevice.status, 200);
  assert.doesNotMatch(degradedDevice.headers.get("content-security-policy")!, /auth\.sso\.example\.test/);
  const degradedHtml = await degradedDevice.text();
  assert.match(degradedHtml, /Example SSO is unavailable/);
  assert.doesNotMatch(degradedHtml, /<form\b/);
  assert.match(degradedHtml, new RegExp(`href="${path.replace(/\//g, "\\/")}(?:\\?[^"]*)?"`));
  const cookie = degradedDevice.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;

  // Failed POST during outage triggers only ONE discovery fetch and keeps the device attempt waiting.
  const devFetchesBeforePost = deviceDiscoveryFetches;
  const failedPost = await oidcOnly.fetch(path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: oidcOnly.origin, cookie, "cf-connecting-ip": "10.10.0.2", "accept-language": "en" },
    body: new URLSearchParams({ csrf }).toString(),
  });
  assert.equal(failedPost.status, 503);
  assert.equal(deviceDiscoveryFetches - devFetchesBeforePost, 1, "failed device POST must not re-fetch discovery");
  assert.match(await failedPost.text(), /Example SSO is unavailable/);

  // Discovery recovers: stale POST from degraded page refreshes page instead of burning `started` with a blocked 302.
  oidcStatus = 200;
  const staleDevicePost = await oidcOnly.fetch(path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: oidcOnly.origin, cookie, "cf-connecting-ip": "10.10.0.2", "accept-language": "en" },
    body: new URLSearchParams({ csrf }).toString(),
  });
  assert.equal(staleDevicePost.status, 200);
  assert.match(staleDevicePost.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/auth\.sso\.example\.test/);
  assert.match(await staleDevicePost.text(), /<form\b/);

  // Following the same-origin reload link gets a fresh page with form-action including AUTH_ORIGIN and active form.
  const freshDevice = await oidcOnly.fetch(path, { headers: { "cf-connecting-ip": "10.10.0.2", "accept-language": "en" } });
  assert.equal(freshDevice.status, 200);
  assert.match(freshDevice.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/auth\.sso\.example\.test/);
  assert.match(await freshDevice.text(), /<form\b/);
  const freshCookie = freshDevice.headers.get("set-cookie")!.split(";")[0]!;
  const freshCsrf = freshCookie.split("=")[1]!;

  const retried = await oidcOnly.fetch(path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: oidcOnly.origin, cookie: freshCookie, "cf-connecting-ip": "10.10.0.2", "accept-language": "en" },
    body: new URLSearchParams({ csrf: freshCsrf }).toString(),
  });
  assert.equal(retried.status, 302);
  const devAuthUrl = new URL(retried.headers.get("location")!);
  assert.equal(devAuthUrl.origin, AUTH_ORIGIN);
  const devCode = randomSecret();
  oidcOnly.codes.set(devCode, {
    sub: "device-user",
    nonce: devAuthUrl.searchParams.get("nonce")!,
    challenge: devAuthUrl.searchParams.get("code_challenge")!,
  });
  const devCb = await oidcOnly.fetch("/v1/auth/google/callback?" + new URLSearchParams({ state: devAuthUrl.searchParams.get("state")!, code: devCode }), {
    redirect: "manual",
    headers: { cookie: retried.headers.get("set-cookie")!.split(";")[0]! },
  });
  assert.equal(devCb.status, 302);
  assert.equal(new URL(devCb.headers.get("location")!).pathname, "/v1/auth/device/complete");
  const polled = await oidcOnly.fetch("/v1/auth/device/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_verifier: devVerifier }),
  });
  assert.equal(polled.status, 200);
  assert.equal(((await polled.json()) as Tokens).email, "deviceuser@sso.example.test");
});

test("device login chooser retry after returning from email code reopens the chooser with recovered CSP and completes token exchange", async (t) => {
  const AUTH_ORIGIN = "https://auth.sso.example.test";
  let oidcStatus: number | "wrong-issuer" = 503;
  const h = await harness({
    oidc: true,
    mail: true,
    oidcAuthorizeOrigin: AUTH_ORIGIN,
    oidcDiscovery: () => oidcStatus,
  });
  t.after(() => h.close());

  const id = randomSecret();
  const verifier = randomSecret();
  const started = await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "10.10.0.4" },
    body: JSON.stringify({ id, code_challenge: await digest(verifier), name: "dev-chooser" }),
  });
  assert.equal(started.status, 200);
  const devPath = new URL(((await started.json()) as { verification_uri: string }).verification_uri).pathname;
  const opened = await h.fetch(devPath, { headers: { "cf-connecting-ip": "10.10.0.4", "accept-language": "en" } });
  assert.equal(opened.status, 200);
  const openedHtml = await opened.text();
  const action = /action="(\/v1\/auth\/login\/[A-Za-z0-9_-]+)"/.exec(openedHtml)![1]!;
  const cookie = opened.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;
  const post = (fields: Record<string, string>) =>
    h.fetch(action, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.10.0.4", "accept-language": "en" },
      body: new URLSearchParams({ csrf, ...fields }).toString(),
    });

  // Enter email code page then go back (moving the device attempt from `waiting` to `choosing`).
  assert.equal((await post({ via: "email", email: "dev-back@example.test" })).status, 200);
  const afterBack = await post({ via: "back" });
  assert.equal(afterBack.status, 200);
  const afterBackHtml = await afterBack.text();
  const retryHref = /<a class="button secondary" href="([^"]+)">/.exec(afterBackHtml)?.[1];
  assert.ok(retryHref, "degraded device chooser after back must render a retry link");

  // Discovery recovers: follow the actual retry link rendered on the page.
  oidcStatus = 200;
  const retried = await h.fetch(retryHref!, {
    headers: { cookie, "cf-connecting-ip": "10.10.0.4", "accept-language": "en" },
  });
  assert.equal(retried.status, 200);
  assert.match(retried.headers.get("content-security-policy")!, /form-action [^;]*https:\/\/auth\.sso\.example\.test/);
  const retriedHtml = await retried.text();
  assert.match(retriedHtml, /value="google"/, "following device chooser retry link after back must reopen chooser, not ended page");

  const goOidc = await post({ via: "google" });
  assert.equal(goOidc.status, 302);
  const authUrl = new URL(goOidc.headers.get("location")!);
  assert.equal(authUrl.origin, AUTH_ORIGIN);
  let pendingCookie = goOidc.headers.get("set-cookie")!.split(";")[0]!;

  // A stale retry GET on the device chooser after redirect must also preserve the pending callback cookie.
  const staleRetry = await h.fetch(retryHref!, {
    headers: { cookie: pendingCookie, "cf-connecting-ip": "10.10.0.4", "accept-language": "en" },
  });
  assert.equal(staleRetry.status, 200);
  const staleSetCookie = staleRetry.headers.get("set-cookie");
  assert.equal(staleSetCookie, null, "stale device retry GET during pending callback must preserve login cookie");
  if (staleSetCookie && /Max-Age=0/i.test(staleSetCookie)) pendingCookie = "";

  const oidcCode = randomSecret();
  h.codes.set(oidcCode, {
    sub: "device-retry-user",
    nonce: authUrl.searchParams.get("nonce")!,
    challenge: authUrl.searchParams.get("code_challenge")!,
  });
  const cb = await h.fetch("/v1/auth/google/callback?" + new URLSearchParams({ state: authUrl.searchParams.get("state")!, code: oidcCode }), {
    redirect: "manual",
    headers: { ...(pendingCookie ? { cookie: pendingCookie } : {}) },
  });
  assert.equal(cb.status, 302);
  assert.equal(new URL(cb.headers.get("location")!).pathname, "/v1/auth/device/complete");

  const tokens = await h.fetch("/v1/auth/device/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_verifier: verifier }),
  });
  assert.equal(tokens.status, 200);
  assert.equal(((await tokens.json()) as Tokens).email, "deviceretryuser@sso.example.test");
});

async function completeRegularEmailDevice(h: Awaited<ReturnType<typeof harness>>, email: string, ip: string) {
  const id = randomSecret(),
    verifier = randomSecret();
  const started = await h.fetch("/v1/auth/device", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ id, code_challenge: await digest(verifier), name: "build-box" }),
  });
  assert.equal(started.status, 200);
  const { verification_uri } = (await started.json()) as { verification_uri: string };
  const page = await h.fetch(new URL(verification_uri).pathname, { headers: { "cf-connecting-ip": ip } });
  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const postForm = (fields: Record<string, string>) =>
    h.fetch(`/v1/auth/login/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": ip },
      body: new URLSearchParams({ csrf: cookie.split("=")[1]!, ...fields }).toString(),
    });
  await postForm({ via: "email", email });
  const done = await postForm({ via: "code", code: codeFor(h, email) });
  assert.equal(done.status, 302);
  const polled = await h.fetch("/v1/auth/device/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, code_verifier: verifier }),
  });
  assert.equal(polled.status, 200);
  const tokens = (await polled.json()) as Tokens;
  const cancel = () =>
    h.fetch("/v1/auth/device/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, code_verifier: verifier }),
    });
  const refresh = () =>
    h.fetch("/v1/auth/refresh", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.refresh_token}`, "content-type": "application/json" },
      body: JSON.stringify({ request_id: ulid() }),
    });
  return { id, verifier, tokens, cancel, refresh };
}

test("device cancel rejects expired regular device login at +60s without revoking active session", async () => {
  const h = await harness({ mail: true });
  try {
    const d60 = await completeRegularEmailDevice(h, "cancel60@example.test", "10.5.0.21");
    assert.equal((await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 60 }) })).status, 200);
    const c60 = await d60.cancel();
    assert.equal(c60.status, 401);
    assert.deepEqual(await c60.json(), { error: "invalid_grant" });
    assert.equal((await d60.refresh()).status, 200, "active session must survive expired cancel at +60s");
  } finally {
    await h.close();
  }
});

test("device cancel rejects expired regular device login at +120s without throwing 500 JWTExpired", async () => {
  const h = await harness({ mail: true });
  try {
    const d120 = await completeRegularEmailDevice(h, "cancel120@example.test", "10.5.0.22");
    assert.equal((await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 120 }) })).status, 200);
    const c120 = await d120.cancel();
    assert.equal(c120.status, 401);
    assert.deepEqual(await c120.json(), { error: "invalid_grant" });
    assert.equal((await d120.refresh()).status, 200, "active session must survive expired cancel at +120s");
  } finally {
    await h.close();
  }
});

test("device cancel within 60s window still revokes the just-issued regular device session", async () => {
  const h = await harness({ mail: true });
  try {
    const dOk = await completeRegularEmailDevice(h, "cancelok@example.test", "10.5.0.23");
    assert.equal((await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 59 }) })).status, 200);
    const cOk = await dOk.cancel();
    assert.equal(cOk.status, 200);
    assert.deepEqual(await cOk.json(), { cancelled: true });
    assert.equal((await dOk.refresh()).status, 401, "in-window cancel still revokes the issued session");
  } finally {
    await h.close();
  }
});
