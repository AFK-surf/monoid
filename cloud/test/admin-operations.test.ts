// What the console's operators do beyond its lists: a report read whole by its number, a code's link for each product,
// a token for a way into a relay and one taken back, the probes kept, a workspace's rigs, its limits given back, owners
// put in and an email added taken back, and every change of theirs in its 操作记录 (GET /v1/admin/audit).
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryAdmin } from "../src/directory/admin.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryMembers } from "../src/directory/members.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryError, fail } from "../src/directory/types.ts";
import { NO_ENTERPRISE } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import type { LockEntry } from "../src/lock.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

async function enroll(h: Harness, token: string, body: Record<string, unknown> = {}) {
  const station = await key();
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0", ...body }),
  });
  assert.equal(response.status, 200);
  return station;
}

const audit = async (admin: ReturnType<Harness["as"]>) =>
  (((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit as any[]).map((a) => [a.actor, a.action, a.target, a.detail]);

test("a report is read whole by its id or its number, though the console's list carries none of its logs", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const bob = h.as(await h.login("bob"));
    const logs = "x".repeat(60_000);
    for (const n of [1, 2, 3]) assert.equal((await bob("POST", "/v1/feedback", { key: `k${n}`, title: `第 ${n} 个`, body: "b", area: "web", ...(n === 1 ? { logs } : {}) })).status, 201);
    const listed = ((await (await admin("GET", "/v1/admin/feedback")).json()) as any).feedback as any[];
    assert.deepEqual(listed.map((f) => [f.number, f.logs, f.has_logs]), [[3, null, false], [2, null, false], [1, null, true]]);
    // The feedback monitor's list has them whole, as before.
    const monitor = ((await (await h.fetch("/v1/admin/feedback/list", { method: "POST", headers: { authorization: `Bearer ${h.feedbackToken}`, "content-type": "application/json" }, body: "{}" })).json()) as any).feedback as any[];
    assert.equal(monitor[2].logs.length, logs.length);
    for (const ref of [listed[2].id, "FB-1", "fb-1", "1"]) {
      const one = (await (await admin("GET", `/v1/admin/feedback/${ref}`)).json()) as any;
      assert.deepEqual([one.item.number, one.item.logs.length, one.item.has_logs, one.item.replies], [1, logs.length, true, []], ref);
    }
    assert.equal((await admin("GET", "/v1/admin/feedback/FB-9")).status, 404);
    assert.equal((await bob("GET", "/v1/admin/feedback/FB-1")).status, 404, "the console's alone");
  } finally {
    await h.close();
  }
});

test("where the cloud answers as two products, a code has each one's sign-up link", async () => {
  const h = await harness({ origin: "https://app.monoid.build", guests: [{ origin: "https://app.still.fail", beta: "https://app.youdid.wtf" }], forwardSecret: "s".repeat(43) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const made = (await (await admin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    assert.equal(made.url, `https://app.monoid.build/?invite=${made.code}`);
    assert.deepEqual(made.links, [{ product: "monoid", url: `https://app.monoid.build/?invite=${made.code}` }, { product: "still.fail", url: `https://app.still.fail/?invite=${made.code}` }]);
    const listed = ((await (await admin("GET", "/v1/admin/invite-codes")).json()) as any).codes[0];
    assert.deepEqual(listed.links, made.links);
  } finally {
    await h.close();
  }
  // One product: one link, as before.
  const one = await harness();
  try {
    const made = (await (await one.as(await one.login("alice"), "admin")("POST", "/v1/admin/invite-codes", {})).json()) as any;
    assert.equal("links" in made, false);
  } finally {
    await one.close();
  }
});

test("a token is made for a way into a relay of the list, its machine saying its own address; one not used is taken back", async () => {
  const BEIJING = "https://203.0.113.7";
  const h = await harness({ relayUrls: BEIJING, relayNames: { [BEIJING]: "北京" } });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    assert.equal((await admin("POST", "/v1/admin/relays/token", { name: "入口", target: "https://nowhere.example" })).status, 400);
    const made = (await (await admin("POST", "/v1/admin/relays/token", { name: "北京转香港", target: BEIJING })).json()) as any;
    assert.equal(made.url, null);
    const listed = async () => ((await (await admin("POST", "/v1/admin/relays/list", {})).json()) as any).tokens as any[];
    const [token] = await listed();
    assert.deepEqual([token.name, token.url, token.target], ["北京转香港", null, BEIJING]);
    assert.match(token.id, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(JSON.stringify(await listed()).includes(made.token), false, "never the token");
    // Its machine enrolls at the address it says: a way into Beijing.
    const ENTRY = "https://198.51.100.4:8443";
    const enrolled = await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: made.token, url: ENTRY }) });
    assert.equal(enrolled.status, 200);
    const relays = ((await (await admin("POST", "/v1/admin/relays/list", {})).json()) as any).relays as any[];
    assert.deepEqual(relays.find((r) => r.url === ENTRY)?.target, BEIJING);
    // Another, taken back before it is used.
    await admin("POST", "/v1/admin/relays/token", { name: "多签了一个" });
    const [extra] = await listed();
    assert.equal((await admin("POST", "/v1/admin/relays/token/revoke", { id: "nope" })).status, 400);
    assert.deepEqual(await (await admin("POST", "/v1/admin/relays/token/revoke", { id: extra.id })).json(), { revoked: true });
    assert.deepEqual(await listed(), []);
    // The operator renames a relay of the list.
    assert.equal((await admin("POST", "/v1/admin/relays/put", { url: BEIJING, name: "北京 2" })).status, 200);
    // (the latest four: the harness put Beijing on the list as it started, by the operator's token)
    assert.deepEqual((await audit(admin)).slice(0, 4).map((a) => a.slice(1, 3)), [["relay.put", "北京 2"], ["relay.token_revoke", extra.id], ["relay.token", "多签了一个"], ["relay.token", "北京转香港"]]);
  } finally {
    await h.close();
  }
});

test("what the probes found of each relay is kept, its latest shown on the console's relays page", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const loads: any = await h.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const load = loads.get(loads.idFromName("primary"));
    const line = { probe_country: "CN", probe_region: "", probe_city: "Beijing", probe_asn: 9808, probe_network: "China Mobile", rtt_avg: 80, loss: 0, status: "finished" };
    await load.recordProbes({ [h.origin]: [line], "https://gone.example": [] });
    const page = (await (await admin("GET", "/v1/admin/relays")).json()) as any;
    assert.deepEqual(page.relays[0].probes, {
      at: h.now(),
      lines: [line],
      cn: { cn_total: 1, cn_ok: 1, cn_failed: 0, cn_tls_reset: 0, cn_rate: 100 },
    });
  } finally {
    await h.close();
  }
});

test("the admin sees a workspace's rigs, gives its limits back, puts owners in and takes an added email back", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const alice = h.as(aliceTokens);
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const home = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
    assert.equal((await alice("POST", `/v1/workspaces/${home}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    const rigToken = ((await (await bob("POST", `/v1/workspaces/${home}/rigs/enrollments`, { name: "build-box" })).json()) as any).token as string;
    const rig = await enroll(h, rigToken, { rig: true });
    const listed = async () => (((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces as any[]).find((w) => w.id === home);
    const w = await listed();
    assert.deepEqual(w.rigs.map((r: any) => [r.id, r.name, r.owner_email]), [[rig.id, "build-box", "bob@example.test"]]);
    assert.deepEqual(w.stations, []);

    // A company's workspace, its limits given back to its creator's plan (the admin's).
    const made = (await (await admin("POST", "/v1/admin/workspaces", { name: "Acme", owners: ["boss@acme.example"], members: 20, stations: 64 })).json()) as any;
    const acme = async () => (((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces as any[]).find((x) => x.id === made.id);
    assert.equal((await acme()).plan, "enterprise");
    const reset = (await (await admin("POST", `/v1/admin/workspaces/${made.id}/limits`, { reset: true })).json()) as any;
    assert.deepEqual([reset.reset, reset.stations], [true, 64]);
    assert.equal((await acme()).plan, "admin");

    // Owners put in: a member made one, an account joined, an email added; one written wrong taken back.
    const ownersOf = (x: any) => [...x.members.filter((m: any) => m.role === "owner").map((m: any) => m.email), ...x.added.map((a: any) => a.email)].sort();
    const put = (await (await admin("POST", `/v1/admin/workspaces/${home}/owners`, { emails: ["bob@example.test", "carol@example.test", "Typo@Example.test"] })).json()) as any;
    assert.deepEqual([put.joined.sort(), put.added], [["bob@example.test"], ["carol@example.test", "typo@example.test"]]);
    assert.deepEqual(ownersOf(await listed()), ["alice@example.test", "bob@example.test", "carol@example.test", "typo@example.test"]);
    assert.equal((await admin("POST", `/v1/admin/workspaces/${home}/added/remove`, { email: "typo@example.test" })).status, 200);
    assert.deepEqual(ownersOf(await listed()), ["alice@example.test", "bob@example.test", "carol@example.test"]);
    // bob, an owner now, may add owners himself.
    assert.equal((await bob("POST", `/v1/workspaces/${home}/members`, { role: "owner", emails: ["dave@example.test"] })).status, 200);

    assert.deepEqual((await audit(admin)).map((a) => a.slice(0, 4)), [
      ["alice@example.test", "workspace.added_remove", "Home", "typo@example.test"],
      ["alice@example.test", "workspace.owners", "Home", "bob@example.test, carol@example.test, Typo@Example.test"],
      ["alice@example.test", "workspace.limits", "Acme", "reset"],
      ["alice@example.test", "workspace.create", "Acme", "boss@acme.example"],
    ]);
  } finally {
    await h.close();
  }
});

test("every change of the operators is noted, by whom, of what as it was called; the scripts' and the monitor's too", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    assert.equal((await admin("POST", `/v1/admin/users/${bobTokens.subject}/beta`, { on: true })).status, 200);
    assert.equal((await admin("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true })).status, 200);
    // A refused one is not noted.
    assert.equal((await admin("POST", `/v1/admin/users/${aliceTokens.subject}/block`, { on: true })).status, 403);
    const code = (await (await admin("POST", "/v1/admin/invite-codes", { note: "给小王", days: 7 })).json()) as any;
    const ws = ((await (await admin("POST", "/v1/admin/workspaces", { name: "Gone", owners: ["x@example.test"], members: 5, stations: 64 })).json()) as any).id as string;
    // Deleted by the scripts' token: still named as it was.
    assert.equal((await h.fetch(`/v1/admin/workspaces/${ws}/delete`, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}` } })).status, 200);
    const missingDelete = await h.fetch(`/v1/admin/workspaces/${ws}/delete`, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}` } });
    assert.equal(missingDelete.status, 404);
    assert.deepEqual(await missingDelete.json(), { error: "workspace_not_found" });
    const badBlock = await h.fetch(`/v1/admin/accounts/${bobTokens.subject}`, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: "{" });
    assert.equal(badBlock.status, 400);
    assert.deepEqual(await badBlock.json(), { error: "invalid_request" });
    const carol = h.as(await h.login("carol"));
    assert.equal((await carol("POST", "/v1/feedback", { key: "k", title: "t", body: "b", area: "web" })).status, 201);
    const fb = ((await (await admin("GET", "/v1/admin/feedback")).json()) as any).feedback[0].id as string;
    assert.equal((await h.fetch(`/v1/admin/feedback/${fb}/status`, { method: "POST", headers: { authorization: `Bearer ${h.feedbackToken}`, "content-type": "application/json" }, body: JSON.stringify({ status: "triaged" }) })).status, 200);
    assert.deepEqual(await audit(admin), [
      ["feedback-monitor", "feedback.status", "FB-1", "triaged"],
      ["admin-token", "workspace.delete", "Gone", ""],
      ["alice@example.test", "workspace.create", "Gone", "x@example.test"],
      ["alice@example.test", "code.create", code.code, "给小王 · days=7"],
      ["alice@example.test", "user.block", "bob@example.test", "on"],
      ["alice@example.test", "user.beta", "bob@example.test", "on"],
    ]);
    assert.equal((await bob("GET", "/v1/admin/audit")).status, 404, "the console's alone");
  } finally {
    await h.close();
  }
});

test("adminAddOwners promotes existing members whose emails have non-ASCII uppercase characters", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const admin = h.as(aliceTokens, "admin");
    const home = ((await (await alice("POST", "/v1/workspaces", { name: "Unicode" })).json()) as { id: string }).id;
    const dir = await h.object("DIRECTORY", "primary");

    // One member with email_lower already populated and one legacy/imported row with email_lower NULL.
    await dir.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, email_lower) VALUES ('sub_umlaut', 'Älice@example.test', 'Älice', '', ?, NULL)", h.now() - 60);
    await dir.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, email_lower) VALUES ('sub_turkish', 'Ömer@example.test', 'Ömer', '', ?, 'ömer@example.test')", h.now() - 60);
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'sub_umlaut', 'member', ?)", home, h.now() - 30);
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'sub_turkish', 'admin', ?)", home, h.now() - 30);

    const put = (await (await admin("POST", `/v1/admin/workspaces/${home}/owners`, { emails: ["Älice@example.test", "ömer@example.test"] })).json()) as { joined: string[]; added: string[]; already: string[] };
    assert.deepEqual(put.joined.sort(), ["älice@example.test", "ömer@example.test"]);
    assert.deepEqual(put.added, []);
    assert.deepEqual(put.already, []);

    const ws = (((await (await admin("GET", "/v1/admin/workspaces")).json()) as { workspaces: { id: string; members: { sub: string; role: string }[] }[] }).workspaces).find((w) => w.id === home)!;
    assert.equal(ws.members.find((m) => m.sub === "sub_umlaut")?.role, "owner");
    assert.equal(ws.members.find((m) => m.sub === "sub_turkish")?.role, "owner");

    // Calling again recognizes them as existing owners without re-promoting.
    const again = (await (await admin("POST", `/v1/admin/workspaces/${home}/owners`, { emails: ["Älice@example.test"] })).json()) as { joined: string[]; added: string[]; already: string[] };
    assert.deepEqual([again.joined, again.added, again.already], [[], [], ["älice@example.test"]]);
  } finally {
    await h.close();
  }
});

test("adminAddOwners retries failed owner notifications on re-add without mailing unaffected owners", async () => {
  let refuse = true;
  const h = await harness({ mail: (m) => (m.to === "bob@example.test" || m.to === "carol@example.test") && refuse ? "E_RATE_LIMIT_EXCEEDED" : true });
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const admin = h.as(aliceTokens, "admin");
    await h.login("bob");
    await h.login("carol");
    await h.login("dave");
    const team = ((await (await alice("POST", "/v1/workspaces", { name: "Team" })).json()) as { id: string }).id;
    const dir = await h.object("DIRECTORY", "primary");
    const waitingRetries = async () => ((await dir.moveExport()).added_mail_retries as { workspace: string; email: string }[]).filter((r) => r.workspace === team).map((r) => r.email).sort();

    // First owner add fails mail for bob; member add fails mail for carol and succeeds for dave.
    const first = (await (await admin("POST", `/v1/admin/workspaces/${team}/owners`, { emails: ["bob@example.test"] })).json()) as { joined: string[]; unmailed: string[] };
    assert.deepEqual([first.joined, first.unmailed], [["bob@example.test"], ["bob@example.test"]]);
    assert.equal(h.mails.filter((m) => m.to === "bob@example.test").length, 0);

    const addedMembers = (await (await alice("POST", `/v1/workspaces/${team}/members`, { role: "member", emails: ["carol@example.test", "dave@example.test"] })).json()) as { unmailed: string[] };
    assert.deepEqual(addedMembers.unmailed, ["carol@example.test"]);
    assert.equal(h.mails.filter((m) => m.to === "dave@example.test").length, 1);
    assert.deepEqual(await waitingRetries(), ["bob@example.test", "carol@example.test"]);

    // Expire dave's daily slot so promoting dave proves non-resend without relying on the same-day rate limit.
    await dir.ageAddedMail(team, "dave@example.test", 86400);

    // Mail recovers: re-calling /owners retries bob (already owner) and carol (promoted) without remailing alice or dave.
    refuse = false;
    const retry = (await (await admin("POST", `/v1/admin/workspaces/${team}/owners`, { emails: ["bob@example.test", "alice@example.test", "carol@example.test", "dave@example.test"] })).json()) as { joined: string[]; already: string[]; unmailed: string[] };
    assert.deepEqual(retry.joined.sort(), ["carol@example.test", "dave@example.test"]);
    assert.deepEqual(retry.already.sort(), ["alice@example.test", "bob@example.test"]);
    assert.deepEqual(retry.unmailed, []);
    assert.equal(h.mails.filter((m) => m.to === "bob@example.test").length, 1);
    assert.equal(h.mails.filter((m) => m.to === "carol@example.test").length, 1);
    assert.equal(h.mails.filter((m) => m.to === "alice@example.test").length, 0);
    assert.equal(h.mails.filter((m) => m.to === "dave@example.test").length, 1);
    assert.deepEqual(await waitingRetries(), [], "successful retry clears added_mail_retries directly");

    // Expire bob and carol's daily slots too so a follow-up call proves cleared retries do not resend past 24 hours.
    await dir.ageAddedMail(team, "bob@example.test", 86400);
    await dir.ageAddedMail(team, "carol@example.test", 86400);
    const third = (await (await admin("POST", `/v1/admin/workspaces/${team}/owners`, { emails: ["bob@example.test", "carol@example.test"] })).json()) as { unmailed: string[] };
    assert.deepEqual(third.unmailed, []);
    assert.equal(h.mails.filter((m) => m.to === "bob@example.test").length, 1);
    assert.equal(h.mails.filter((m) => m.to === "carol@example.test").length, 1);
    assert.deepEqual(await waitingRetries(), []);
  } finally {
    await h.close();
  }
});

test("adminAddOwners enforces linear lock roles atomically across mixed batches", async () => {
  const h = await harness({ mail: true });
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const admin = h.as(aliceTokens, "admin");
    const bobTokens = await h.login("bob");
    const carolTokens = await h.login("carol");
    const daveTokens = await h.login("dave");
    const frankTokens = await h.login("frank");
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Locked" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@example.test", "carol@example.test", "frank@example.test"] })).status, 200);
    h.mails.length = 0;

    // Enable linear lock: sign bob as owner, carol as member, and omit frank from the lock.
    const owner = signer(aliceTokens.subject);
    let last: LockEntry | null = await owner.genesis(ws, {});
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    last = await owner.entry(ws, last, "member", { sub: bobTokens.subject, email: "bob@example.test", role: "owner" });
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    last = await owner.entry(ws, last, "member", { sub: carolTokens.subject, email: "carol@example.test", role: "member" });
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);

    const dir = await h.object("DIRECTORY", "primary");
    const snapshot = async () => {
      const exp = await dir.moveExport();
      return {
        members: (exp.members as { workspace: string; sub: string; role: string }[]).filter((m) => m.workspace === ws),
        added: (exp.added as { workspace: string; email: string; role: string }[]).filter((a) => a.workspace === ws),
        revocations: (exp.revocations as { workspace: string; kind: string; id: string }[]).filter((r) => r.workspace === ws),
      };
    };

    // Mixed batch (non-member dave, unregistered erin, lock-owner bob, lock-member carol) fails atomically with 409.
    const refused = await admin("POST", `/v1/admin/workspaces/${ws}/owners`, {
      emails: ["dave@example.test", "erin@example.test", "bob@example.test", "carol@example.test"],
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: "lock_role_required" });
    const afterRefusal = await snapshot();
    assert.equal(afterRefusal.members.find((m) => m.sub === bobTokens.subject)?.role, "member", "bob not promoted");
    assert.equal(afterRefusal.members.find((m) => m.sub === carolTokens.subject)?.role, "member", "carol not promoted");
    assert.equal(afterRefusal.members.find((m) => m.sub === daveTokens.subject), undefined, "dave not joined");
    assert.deepEqual(afterRefusal.added, [], "erin not inserted into added");
    assert.deepEqual(afterRefusal.revocations, [], "no revocations written on refusal");
    assert.equal(h.mails.length, 0, "no mails sent on refusal");

    // Member absent from the linear lock also fails atomically with 409.
    const refusedAbsent = await admin("POST", `/v1/admin/workspaces/${ws}/owners`, {
      emails: ["dave@example.test", "frank@example.test"],
    });
    assert.equal(refusedAbsent.status, 409);
    assert.deepEqual(await refusedAbsent.json(), { error: "lock_role_required" });
    const afterAbsent = await snapshot();
    assert.equal(afterAbsent.members.find((m) => m.sub === frankTokens.subject)?.role, "member");
    assert.equal(afterAbsent.members.find((m) => m.sub === daveTokens.subject), undefined);
    assert.deepEqual(afterAbsent.revocations, []);

    // Once carol is signed as owner in the linear lock, the same mixed batch succeeds.
    last = await owner.entry(ws, last, "member", { sub: carolTokens.subject, email: "carol@example.test", role: "owner" });
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    const ok = await admin("POST", `/v1/admin/workspaces/${ws}/owners`, {
      emails: ["dave@example.test", "erin@example.test", "bob@example.test", "carol@example.test"],
    });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { joined: string[]; added: string[]; already: string[]; unmailed: string[] };
    assert.deepEqual(body.joined.sort(), ["bob@example.test", "carol@example.test", "dave@example.test"]);
    assert.deepEqual(body.added, ["erin@example.test"]);
    assert.deepEqual(body.already, []);
    assert.deepEqual(body.unmailed, []);

    const afterSuccess = await snapshot();
    assert.equal(afterSuccess.members.find((m) => m.sub === bobTokens.subject)?.role, "owner");
    assert.equal(afterSuccess.members.find((m) => m.sub === carolTokens.subject)?.role, "owner");
    assert.equal(afterSuccess.members.find((m) => m.sub === daveTokens.subject)?.role, "owner");
    assert.deepEqual(afterSuccess.added.map((a) => [a.email, a.role]), [["erin@example.test", "owner"]]);
    assert.deepEqual(
      afterSuccess.revocations.filter((r) => r.kind === "sub").map((r) => r.id).sort(),
      [bobTokens.subject, carolTokens.subject].sort(),
    );
  } finally {
    await h.close();
  }
});

test("adminAddOwners enforces enterprise checkMemberRoleChange atomically across mixed batches", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const sql = {
      exec(query: string, ...args: SQLInputValue[]) {
        if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) return { toArray: () => sqlite.prepare(query).all(...args) };
        if (args.length === 0) sqlite.exec(query);
        else sqlite.prepare(query).run(...args);
        return { toArray: () => [] };
      },
    };
    const transactionSync = <T>(run: () => T): T => {
      sqlite.exec("SAVEPOINT tx");
      try {
        const out = run();
        sqlite.exec("RELEASE tx");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK TO tx; RELEASE tx");
        throw error;
      }
    };
    const db = new DirectoryDb({ storage: { sql, transactionSync } } as unknown as DurableObjectState, {} as Env);
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    sqlite.exec(`INSERT INTO users (sub, email, name, created_at, email_lower) VALUES
      ('sub_owner', 'alice@example.test', 'Alice', 1, 'alice@example.test'),
      ('sub_ok', 'bob@example.test', 'Bob', 1, 'bob@example.test'),
      ('sub_restricted', 'Älice-guest@example.test', 'Älice', 1, NULL),
      ('sub_outside', 'dave@example.test', 'Dave', 1, 'dave@example.test');
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('ws', 'Enterprise', 'sub_owner', 1);
      INSERT INTO members (workspace, sub, role, added_at) VALUES
        ('ws', 'sub_owner', 'owner', 1),
        ('ws', 'sub_ok', 'member', 2),
        ('ws', 'sub_restricted', 'member', 3);`);

    const checked: [string, string, string][] = [];
    db.enterprise = {
      ...NO_ENTERPRISE,
      checkMemberRoleChange(workspace, sub, role) {
        checked.push([workspace, sub, role]);
        if (sub === "sub_restricted") fail(403, "guest_role_forbidden");
      },
    };

    const revoked: [string, string, string][] = [];
    const changed: string[] = [];
    const told: string[][] = [];
    const mailed: string[][] = [];
    const host = {
      memberCap: () => 20,
      seats: (workspace: string) =>
        (db.one("SELECT COUNT(*) AS n FROM members WHERE workspace = ?", workspace)!.n as number)
        + (db.one("SELECT COUNT(*) AS n FROM added WHERE workspace = ?", workspace)!.n as number),
      lockMembers: () => null,
      addEmailsTx: (by: string, workspace: string, role: "owner", wanted: string[]) => members.addEmailsTx(by, workspace, role, wanted),
      revoke: (workspace: string, kind: string, id: string) => { revoked.push([workspace, kind, id]); },
      changed: (workspace: string) => { changed.push(workspace); return null; },
      notifyStationPeers() {},
      tell: (subs: string[]) => { told.push([...subs]); },
      wakePersonLocks() {},
      toMail: (_by: string, _workspace: string, joined: string[], added: string[], already: string[]) => {
        mailed.push([...joined, ...added, ...already]);
        return { workspace: "Enterprise", by: "", to: [] };
      },
    } as unknown as DirectoryHost;
    const members = new DirectoryMembers(db, host);
    const admin = new DirectoryAdmin(db, host, () => undefined);

    const memberRoles = () =>
      (sqlite.prepare("SELECT sub, role FROM members WHERE workspace = 'ws' ORDER BY sub").all() as { sub: string; role: string }[])
        .map((r) => [r.sub, r.role]);
    const addedRows = () =>
      (sqlite.prepare("SELECT email, role FROM added WHERE workspace = 'ws' ORDER BY email").all() as { email: string; role: string }[])
        .map((r) => [r.email, r.role]);

    // Mixed batch with non-member dave, unregistered erin, promotable bob, and restricted Unicode member Älice-guest fails atomically.
    assert.throws(
      () => admin.adminAddOwners("sub_owner", "ws", ["dave@example.test", "erin@example.test", "bob@example.test", "Älice-guest@example.test"]),
      (error: unknown) => error instanceof DirectoryError && error.status === 403 && error.code === "guest_role_forbidden",
    );
    assert.deepEqual(checked, [
      ["ws", "sub_ok", "owner"],
      ["ws", "sub_restricted", "owner"],
    ]);
    assert.deepEqual(memberRoles(), [
      ["sub_ok", "member"],
      ["sub_owner", "owner"],
      ["sub_restricted", "member"],
    ], "no member role changed or new member joined on refusal");
    assert.deepEqual(addedRows(), [], "no added row written on refusal");
    assert.deepEqual(revoked, [], "no credentials revoked on refusal");
    assert.deepEqual([changed, told, mailed], [[], [], []], "no notifications or mail triggered on refusal");

    // Without the restricted member, the mixed batch passes enterprise role validation and commits cleanly.
    checked.length = 0;
    const ok = admin.adminAddOwners("sub_owner", "ws", ["dave@example.test", "erin@example.test", "bob@example.test"]);
    assert.deepEqual(checked, [["ws", "sub_ok", "owner"]]);
    assert.deepEqual(ok.joined.sort(), ["bob@example.test", "dave@example.test"]);
    assert.deepEqual(ok.added, ["erin@example.test"]);
    assert.deepEqual(memberRoles(), [
      ["sub_ok", "owner"],
      ["sub_outside", "owner"],
      ["sub_owner", "owner"],
      ["sub_restricted", "member"],
    ]);
    assert.deepEqual(addedRows(), [["erin@example.test", "owner"]]);
    assert.deepEqual(revoked, [["ws", "sub", "sub_ok"]]);
    assert.deepEqual(told, [["sub_ok"]]);
  } finally {
    await Promise.resolve();
    sqlite.close();
  }
});
