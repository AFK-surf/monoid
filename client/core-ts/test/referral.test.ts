// An account's referral (still.fail cloud's GET /v1/me/referral, POST /v1/me/referral/claim; ops.ts `account.referral`,
// `account.claimReferral`): read as that account and answered as the cloud said it; someone's code claimed, then the
// account's `/v1/me` read again (sync/cloud.ts `afterWrite`); a code refused answered with the cloud's code, its status
// and the person's words for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Core } from "../src/core.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { answers, call, signIn } from "./helpers.ts";

function answering(host: FakeHost, claim: () => ReturnType<typeof jsonResponse>): [string, string, unknown][] {
  const sent: [string, string, unknown][] = [];
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    sent.push([req.method, path, req.body ? JSON.parse(new TextDecoder().decode(req.body)) : null]);
    if (path === "/v1/me") return jsonResponse(200, { user: { sub: "s1", email: "lin@example.com", name: "Lin", picture: "" }, workspaces: [], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/me/referral") {
      return jsonResponse(200, { code: "ABCD2345", url: "https://stillfail.test/?ref=ABCD2345", activated: 1, pending: 0, claimed_by_me: false, claimed_activated: false, plan: "free", limits: {}, cap: {} });
    }
    if (path === "/v1/me/referral/claim") return claim();
    return jsonResponse(404, { error: "not_found" });
  });
  return sent;
}

test("an_accounts_referral_is_read_as_the_cloud_answered_it_and_reads_nothing_else_again", async () => {
  const host = new FakeHost();
  signIn(host);
  const sent = answering(host, () => jsonResponse(200, { ok: true }));
  const core = await Core.create(host, { clock: host.time.clock });
  const ui = core.connect();
  await host.settle();
  host.takeEmitted();
  const before = sent.length;
  call(core, ui, 1, "account.referral", { account: "s1" });
  await host.settle();
  const answer = answers(host.takeEmitted(), 1);
  assert.deepEqual((answer?.ok as { code: string; url: string }).code, "ABCD2345");
  assert.equal((answer?.ok as { url: string }).url, "https://stillfail.test/?ref=ABCD2345");
  assert.deepEqual(sent.slice(before).map(([m, p]) => `${m} ${p}`), ["GET /v1/me/referral"]);
  core.close();
});

test("someones_code_claimed_as_the_account_is_sent_as_given_and_its_me_read_again", async () => {
  const host = new FakeHost();
  signIn(host);
  const sent = answering(host, () => jsonResponse(200, { ok: true, inviter_name: "Alice" }));
  const core = await Core.create(host, { clock: host.time.clock });
  const ui = core.connect();
  await host.settle();
  host.takeEmitted();
  const before = sent.length;
  call(core, ui, 1, "account.claimReferral", { account: "s1", code: "ABCD2345" });
  await host.settle();
  assert.deepEqual(answers(host.takeEmitted(), 1)?.ok, { ok: true, inviter_name: "Alice" });
  assert.deepEqual(sent.slice(before), [["POST", "/v1/me/referral/claim", { code: "ABCD2345" }], ["GET", "/v1/me", null]]);
  core.close();
});

test("a_code_the_cloud_refuses_is_answered_with_its_code_status_and_words", async () => {
  for (const [status, code] of [[404, "referral_invalid"], [409, "referral_self"], [409, "referral_already_claimed"], [409, "referral_cycle"], [403, "referral_ineligible"]] as const) {
    const host = new FakeHost();
    signIn(host);
    answering(host, () => jsonResponse(status, { error: code }));
    const core = await Core.create(host, { clock: host.time.clock });
    const ui = core.connect();
    await host.settle();
    host.takeEmitted();
    call(core, ui, 1, "account.claimReferral", { account: "s1", code: "ABCD2345" });
    await host.settle();
    const error = answers(host.takeEmitted(), 1)?.error as { code: string; status: number; message: string };
    assert.deepEqual([error.code, error.status], [code, status]);
    assert.notEqual(error.message, code, `${code} is said in words`);
    core.close();
  }
});
