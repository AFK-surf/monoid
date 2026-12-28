import assert from "node:assert/strict";
import test from "node:test";
import { ulid } from "ulid";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import { harness } from "./harness.ts";

// A device let in by another app of the person's with that app's own session (login.ts `approveDevice`): still.fail
// approving monoid's sign-in, each on its own origin of the one cloud.
const SECRET = "s".repeat(40);
const GUEST = "https://app.still.fail";
const HERE = "https://app.monoid.build";
type H = Awaited<ReturnType<typeof harness>>;
const start = () => harness({ origin: HERE, guests: [{ origin: GUEST }], forwardSecret: SECRET });
/** As still.fail's Worker forwards what reaches its origin, each call from an address of its own (the sign-ins' limit). */
let from = 0;
const guest = () => ({ "x-stillfail-forwarded-origin": GUEST, "x-stillfail-forward-secret": SECRET, "x-stillfail-forwarded-for": `10.20.${(++from >> 8) & 255}.${from & 255}` });
const answer = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, any> });
const post = async (h: H, path: string, body: unknown, headers: Record<string, string> = {}) =>
  answer((await h.fetch(path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `10.21.${(++from >> 8) & 255}.${from & 255}`, ...headers }, body: JSON.stringify(body) })) as unknown as Response);

async function device(h: H, handover: boolean | null = true) {
  const id = randomSecret(), verifier = randomSecret(), challenge = await digest(verifier);
  const begun = await post(h, "/v1/auth/device", { id, code_challenge: challenge, name: "monoid", ...(handover === null ? {} : { handover }) });
  assert.equal(begun.status, 200);
  const ask = (path: string) => (token: string, with_ = challenge) => post(h, path, { id, code_challenge: with_ }, { ...guest(), authorization: `Bearer ${token}` });
  return {
    id, verifier, challenge, begun: begun.body,
    approve: ask("/v1/auth/device/approve"),
    revoke: ask("/v1/auth/device/approve/revoke"),
    take: () => post(h, "/v1/auth/device/token", { id, code_verifier: verifier }),
    cancel: () => post(h, "/v1/auth/device/cancel", { id, code_verifier: verifier }),
    login: () => h.object("LOGINS", id),
  };
}
const refresh = (h: H, token: string) => post(h, "/v1/auth/refresh", { request_id: ulid() }, { authorization: `Bearer ${token}` });
const sessions = async (h: H, sub: string) => ((await (await h.object("ACCOUNTS", sub)).statistics()).account ?? []) as { id: string; generation: number }[];
const later = async (h: H, seconds: number) => assert.equal((await post(h, "/__test/later", { seconds })).status, 200);
const identityOf = (who: Tokens) => ({ sub: who.subject, email: who.email, name: "", picture: "" });
/** `n` more sessions of that account, as so many sign-ins make them. */
const fill = async (h: H, who: Tokens, n: number) => {
  const account = await h.object("ACCOUNTS", who.subject);
  for (let i = 0; i < n; i++) assert.equal(((await account.create(identityOf(who), ulid(), "x")) as Response).status, 200);
};
/** The attempt as it is kept now, to be put back as it was before its device asked for its session. */
const kept = async (d: { login(): Promise<any> }) => JSON.parse(JSON.stringify(await (await d.login()).stored())) as Record<string, unknown>;
const logout = (h: H, token: string) => post(h, "/v1/auth/logout", { all: false }, { authorization: `Bearer ${token}` });

async function withHarness(run: (h: H, old: Tokens) => Promise<void>) {
  const h = await start();
  try {
    await run(h, await h.login("lin"));
  } finally {
    await h.close();
  }
}

test("a device's sign-in approved by the person's other app, on the other product's origin, is its own session of the same account", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    assert.equal(d.begun.handover, true);
    assert.ok(d.begun.verification_uri.startsWith(HERE));
    assert.equal((await d.take()).status, 202, "nothing to take before it is approved");
    const approved = await d.approve(old.refresh_token);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.expires_at, h.now() + 300);
    assert.equal((await kept(d)).origin, HERE, "still of the origin it began on");
    const taken = await d.take();
    assert.equal(taken.status, 200);
    assert.equal(taken.body.subject, old.subject);
    assert.equal(taken.body.email, old.email);
    assert.notEqual(taken.body.session_id, old.session_id);
    assert.equal((await sessions(h, old.subject)).length, 2);
    assert.equal((await refresh(h, old.refresh_token)).status, 200, "the app that approved is still signed in");
    assert.equal((await refresh(h, taken.body.refresh_token)).status, 200);
  }));

test("what a cloud's device sign-in answered before is as it was: no mark, nothing to approve", () =>
  withHarness(async (h, old) => {
    for (const mark of [null, false]) {
      const d = await device(h, mark);
      assert.equal("handover" in d.begun, false);
      assert.equal((await d.approve(old.refresh_token)).status, 410);
      assert.equal((await d.revoke(old.refresh_token)).status, 410);
      assert.equal((await d.take()).status, 202);
      assert.equal((await h.fetch(`/v1/auth/device/${d.id}`)).status, 200);
    }
    assert.equal((await post(h, "/v1/auth/device", { id: randomSecret(), code_challenge: randomSecret(), name: "x", handover: "yes" })).status, 400);
    assert.equal((await post(h, "/v1/auth/device", { id: randomSecret(), code_challenge: randomSecret(), name: "x", handover: true, client_id: "monoid-link", nonce: randomSecret() })).status, 400);
  }));

test("one to be approved is never signed in on a page", () =>
  withHarness(async (h) => {
    const d = await device(h);
    const page = await h.fetch(`/v1/auth/device/${d.id}`);
    assert.equal(page.headers.get("set-cookie"), null);
    assert.doesNotMatch(await page.text(), /<form/);
    assert.equal((await d.take()).status, 202, "and it is left as it was");
  }));

test("whose session asks is told before anything of the attempt, and the attempt before whose approval it is", () =>
  withHarness(async (h, old) => {
    const other = await h.login("mei");
    const gone = { ...(await device(h)) };
    const d = await device(h);
    await (await gone.login()).forget();
    for (const what of ["approve", "revoke"] as const) {
      for (const bad of ["not-a-token", old.access_token]) {
        assert.equal((await d[what](bad)).status, 401);
        assert.equal((await gone[what](bad)).status, 401, "a credential not good learns not even that there is none");
      }
      assert.equal((await gone[what](old.refresh_token)).status, 410);
      assert.equal((await d[what](old.refresh_token, randomSecret())).status, 410, "another challenge: none such");
    }
    // Approved, taken, and cancelled: another session is told the same of each.
    const refused = async () => {
      for (const what of ["approve", "revoke"] as const) {
        const r = await d[what](other.refresh_token);
        assert.deepEqual([r.status, r.body.error], [403, "not_approver"]);
      }
    };
    assert.equal((await d.approve(old.refresh_token)).status, 200);
    await refused();
    assert.equal((await d.take()).status, 200);
    await refused();
    assert.equal((await d.cancel()).status, 200);
    await refused();
  }));

test("a refresh credential rotated already approves nothing and ends nothing", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    const next = (await refresh(h, old.refresh_token)).body;
    assert.equal((await d.approve(old.refresh_token)).status, 401);
    assert.equal((await d.approve(next.refresh_token)).status, 200, "the session goes on, and its current one is good");
    assert.equal((await d.revoke(old.refresh_token)).status, 401);
    assert.equal((await refresh(h, next.refresh_token)).status, 200);
  }));

test("asked again, an approval answers the same for no longer; taken or cancelled, it says which", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    const first = await d.approve(old.refresh_token);
    await later(h, 60);
    assert.deepEqual(await d.approve(old.refresh_token), first);
    assert.equal((await d.take()).status, 200);
    for (const what of ["approve", "revoke"] as const) assert.deepEqual(await d[what](old.refresh_token), { status: 409, body: { error: "already_used" } });
    const c = await device(h);
    assert.equal((await c.cancel()).status, 200);
    assert.deepEqual(await c.approve(old.refresh_token), { status: 409, body: { error: "login_cancelled" } });
    assert.equal((await c.revoke(old.refresh_token)).status, 200);
    const e = await device(h);
    assert.equal((await e.approve(old.refresh_token)).status, 200);
    await later(h, 300);
    for (const what of ["approve", "revoke"] as const) assert.equal((await e[what](old.refresh_token)).status, 410);
    assert.equal((await e.take()).status, 401);
  }));

test("an approval given up lets nobody in, before it was given too", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    assert.equal((await d.approve(old.refresh_token)).status, 200);
    assert.equal((await d.revoke(old.refresh_token)).status, 200);
    assert.equal((await d.revoke(old.refresh_token)).status, 200, "said again");
    assert.equal((await d.take()).status, 403);
    assert.equal((await d.approve(old.refresh_token)).status, 409);
    // The approval still on its way when it was given up.
    const e = await device(h);
    assert.equal((await e.revoke(old.refresh_token)).status, 200);
    assert.equal((await e.approve(old.refresh_token)).status, 409);
    assert.equal((await e.take()).status, 403);
    assert.equal((await sessions(h, old.subject)).length, 1);
  }));

test("an account several people sign in to with a password approves none", async () => {
  const h = await harness({ reviewAccounts: JSON.stringify([{ email: "review@example.test", password: "correct horse battery" }]) });
  try {
    const shared = (await post(h, "/v1/auth/password", { email: "review@example.test", password: "correct horse battery" })).body as Tokens;
    const d = await device(h);
    assert.deepEqual(await d.approve(shared.refresh_token), { status: 403, body: { error: "account_not_allowed" } });
  } finally {
    await h.close();
  }
});

test("a blocked account approves none, and one approved is not made after it is blocked", () =>
  withHarness(async (h, old) => {
    const d = await device(h), e = await device(h);
    assert.equal((await d.approve(old.refresh_token)).status, 200);
    await (await h.object("ACCOUNTS", old.subject)).administer(true);
    assert.equal((await e.approve(old.refresh_token)).status, 401);
    assert.equal((await d.take()).status, 403);
  }));

test("an account with all its sessions is told so as it approves; one full since is told as the device takes it", () =>
  withHarness(async (h, old) => {
    await fill(h, old, 14);
    const d = await device(h), e = await device(h);
    assert.equal((await d.approve(old.refresh_token)).status, 200);
    await fill(h, old, 1);
    assert.deepEqual(await e.approve(old.refresh_token), { status: 409, body: { error: "too_many_sessions" } });
    assert.equal((await d.take()).status, 429);
    assert.equal((await d.take()).status, 429, "and may be asked again");
    assert.equal((await sessions(h, old.subject)).length, 16);
  }));

test("whoever approved signed out, expired or idle before the device took it: it is not let in", async () => {
  for (const how of ["logout", "idle", "absolute"] as const)
    await withHarness(async (h, old) => {
      const keep = await h.login("lin");
      const d = await device(h);
      assert.equal((await d.approve(old.refresh_token)).status, 200);
      if (how === "logout") assert.equal((await logout(h, old.refresh_token)).status, 200);
      else await (await h.object("ACCOUNTS", old.subject)).expire(old.session_id, how);
      assert.equal((await d.take()).status, 401, how);
      assert.deepEqual((await sessions(h, old.subject)).map((s) => s.id), [keep.session_id]);
    });
});

test("the answer lost, the device asks for the same one again within five minutes", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    await d.approve(old.refresh_token);
    const first = await d.take();
    await later(h, 299);
    assert.deepEqual(await d.take(), first);
    await later(h, 1);
    assert.equal((await d.take()).status, 401);
  }));

test("a session made whose answer was never written down is given another credential in its place", () =>
  withHarness(async (h, old) => {
    await fill(h, old, 14);
    const d = await device(h);
    await d.approve(old.refresh_token);
    const before = await kept(d);
    const lost = await d.take();
    await (await d.login()).put({ ...before, issue: 1 });
    const again = await d.take();
    assert.equal(again.status, 200, "the last session there is room for is not in its own way");
    assert.equal(again.body.session_id, lost.body.session_id);
    assert.equal((await sessions(h, old.subject)).length, 16);
    assert.equal((await h.as(again.body as Tokens)("GET", "/v1/me")).status, 200, "its access credential is good");
    assert.equal((await refresh(h, again.body.refresh_token)).status, 200);
  }));

test("an ask from before that comes late changes nothing of the session the device has", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    await d.approve(old.refresh_token);
    const taken = await d.take();
    const account = await h.object("ACCOUNTS", old.subject);
    const late = async (issue: number) => answer((await account.create(identityOf(old), taken.body.session_id, "monoid", undefined, undefined, { approvedBy: old.session_id, issue })) as Response);
    assert.deepEqual(await late(1), { status: 409, body: { error: "login_superseded" } });
    // Nor once whoever approved it has signed out: it is the device's own by then.
    await logout(h, old.refresh_token);
    assert.equal((await late(1)).status, 409);
    const next = await refresh(h, taken.body.refresh_token);
    assert.equal(next.status, 200);
    assert.deepEqual(await late(2), { status: 409, body: { error: "session_in_use" } });
    assert.equal((await refresh(h, next.body.refresh_token)).status, 200);
    // And once signed out it is not made again.
    const last = await h.login("lin");
    await logout(h, next.body.refresh_token);
    assert.equal((await late(3)).status, 401);
    assert.deepEqual((await sessions(h, old.subject)).map((s) => s.id), [last.session_id]);
  }));

test("a session never answered goes as its device cancels, once; one answered goes by its own credential", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    await d.approve(old.refresh_token);
    const before = await kept(d);
    const lost = await d.take();
    await (await d.login()).put({ ...before, issue: 1 });
    assert.equal((await sessions(h, old.subject)).length, 2);
    assert.deepEqual(await d.cancel(), { status: 200, body: { cancelled: true } });
    assert.deepEqual((await sessions(h, old.subject)).map((s) => s.id), [old.session_id], "nobody has it, and it is not left");
    assert.equal((await refresh(h, lost.body.refresh_token)).status, 401);
    assert.equal((await d.cancel()).status, 200, "said again");
    assert.equal((await d.take()).status, 403);
    // Approved, and never asked for: none was made.
    const e = await device(h);
    await e.approve(old.refresh_token);
    assert.equal((await e.cancel()).status, 200);
    const f = await device(h);
    await f.approve(old.refresh_token);
    await f.take();
    assert.equal((await f.cancel()).status, 200);
    assert.deepEqual((await sessions(h, old.subject)).map((s) => s.id), [old.session_id]);
  }));

test("a session never answered goes with its approval: given up, or whoever approved it signed out", async () => {
  for (const how of ["revoke", "logout"] as const)
    await withHarness(async (h, old) => {
      const keep = await h.login("lin");
      const d = await device(h);
      await d.approve(old.refresh_token);
      const before = await kept(d);
      await d.take();
      await (await d.login()).put({ ...before, issue: 1 });
      if (how === "revoke") assert.equal((await d.revoke(old.refresh_token)).status, 200);
      else await logout(h, old.refresh_token);
      assert.equal((await d.take()).status, how === "revoke" ? 403 : 401);
      const left = (await sessions(h, old.subject)).map((s) => s.id);
      assert.deepEqual(left.sort(), (how === "revoke" ? [keep.session_id, old.session_id] : [keep.session_id]).sort());
    });
});

test("cancelling an expired taken handover attempt returns 401 without crashing or revoking the handed-over session", () =>
  withHarness(async (h, old) => {
    const d = await device(h);
    assert.equal((await d.approve(old.refresh_token)).status, 200);
    const taken = await d.take();
    assert.equal(taken.status, 200);
    await later(h, 300);
    // Past HANDOVER_TTL_SEC (before DO alarm deletes the attempt): cancel must return 401 invalid_grant,
    // not crash with HTTP 500 on an expired sealed receipt or revoke the active handed-over session.
    const cancelRes = await h.fetch("/v1/auth/device/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: d.id, code_verifier: d.verifier }),
    });
    assert.equal(cancelRes.status, 401, "expired handover cancel must return 401, not 500 JWTExpired");
    assert.deepEqual(await cancelRes.json(), { error: "invalid_grant" });
    assert.equal((await refresh(h, taken.body.refresh_token)).status, 200, "handed-over session stays active");
    assert.equal((await sessions(h, old.subject)).length, 2);
  }));

test("cancelling an expired approved-before-take handover attempt returns 401 invalid_grant", () =>
  withHarness(async (h, old) => {
    const e = await device(h);
    assert.equal((await e.approve(old.refresh_token)).status, 200);
    await later(h, 300);
    assert.deepEqual(await e.cancel(), { status: 401, body: { error: "invalid_grant" } });
  }));
