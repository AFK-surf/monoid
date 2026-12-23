import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

test("only Google's signed hosted domain matching the verified address proves control", async t => {
  const h = await harness({ loginLimitTimes: 5 });
  t.after(() => h.close());
  const cases: [unknown, string, boolean][] = [
    ["ACME.example", "acme.EXAMPLE", true],
    ["例え.example", "xn--r8jz45g.example", true],
    ["bu\u0308cher.example", "bücher.example", true],
    ["café.example", "cafe\u0301.example", true],
    [undefined, "acme.example", false],
    ["other.example", "acme.example", false],
    ["acme.example", "sub.acme.example", false],
    [["acme.example"], "acme.example", false],
    ["acme.example.", "acme.example", false],
    ["acme.example", "acme.example.", false],
    ["acme.example:443", "acme.example", false],
    ["acme.example\n", "acme.example", false],
    ["%61cme.example", "acme.example", false],
    ["0x7f.1", "127.0.0.1", false],
  ];
  for (const domain of ["a..example", "-a.example", "a_b.example", "localhost", "127.0.0.1", "a".repeat(64) + ".example"])
    cases.push([domain, domain, false]);
  for (const mark of ["\u200b", "\u00ad", "\ufe0f", "\u2060", "\u034f", "\u180e", "\u{E0100}"]) {
    const domain = "ac" + mark + "me.example";
    cases.push([domain, "acme.example", false], ["acme.example", domain, false]);
  }
  for (const [i, [hd, domain, accepted]] of cases.entries()) {
    const sub = "user" + i;
    const flow = await h.begin(sub);
    h.codes.get(flow.googleCode)!.claims = { email: sub + "@" + domain, hd };
    const { code } = await h.complete(flow, "acme.example");
    assert.equal((await h.exchange(flow, code)).status, 200);
    assert.equal(await h.signInProof(sub), accepted ? "google_workspace" : undefined, String(hd));
    if (accepted) assert.equal(await (await h.object("ACCOUNTS", sub)).storedProof(), false);
  }
});

test("a matching hd from another issuer gives no proof", async t => {
  const h = await harness({ oidc: true });
  t.after(() => h.close());
  const flow = await h.begin("lin");
  h.codes.get(flow.googleCode)!.claims = { hd: "sso.example.test" };
  const response = await h.exchange(flow, (await h.complete(flow)).code);
  const { subject } = await response.json() as { subject: string };
  assert.match(subject, /^oi-/);
  assert.equal(await h.signInProof(subject), undefined);
});

test("the sign-in hook ignores an unknown proof", async t => {
  const h = await harness();
  t.after(() => h.close());
  const dir = await h.object("DIRECTORY", "primary");
  await dir.upsertUser({ sub: "lin", email: "lin@example.com", name: "", picture: "" }, "unknown");
  assert.equal(await h.signInProof("lin"), undefined);
});
