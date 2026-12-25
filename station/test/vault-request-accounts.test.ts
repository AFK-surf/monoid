// Whose a request of an encrypted vault is, by account and never by email (vault/request-accounts.ts). Lin (`alice`, the
// lock's owner) had lin@example.com and has lin.new@example.com now; Mei (`bob`) was given lin@example.com after that
// and is in the lock too. Every member's step goes through the vault's routes, as a device's request does. The Pion
// station's twin: host_vault `request_accounts_test.pion`.
import assert from "node:assert/strict";
import test from "node:test";
import type { SeenAccounts } from "../src/vault/plain-accounts.ts";
import { zeroLeakCleanupInTx } from "../src/vault/reset.ts";
import { AT, MEI, NEW, OLD, type Sub, WS, type Who, lin, world } from "./vault-accounts-world.ts";

for (const [roster, chat] of [[OLD, NEW], [NEW, OLD], [OLD, OLD]] as const) {
  test(`who changed their email decides what is kept for them: the lock says ${roster}, the chat ${chat}`, async (t) => {
    const w = world(t, { alice: roster, bob: MEI }), mei: Who = { sub: "bob", email: MEI };
    w.boxes("alice");
    const r = await w.save(w.chat("s1", chat, "alice"));
    assert.deepEqual([r.ownerSub, r.owner], ["alice", chat], "the account is said, the email kept for people");
    assert.deepEqual(w.sealedTo(r.id), [w.device("alice")]);
    assert.deepEqual(await w.sees(lin), [r.id]);
    assert.deepEqual(await w.sees(mei), []);
    assert.deepEqual(w.secrets.tells(r), { workspace: WS, subs: ["alice"] });
    const no = await w.denies(mei, r.id);
    assert.equal(no.status, 409);
    assert.match(no.body.error, /only the person it is kept for/);
    assert.equal((await w.denies(lin, r.id)).status, 200);
  });
}

for (const whose of ["alice", "bob"] as const) {
  test(`an email two members have had: a chat of ${whose} keeps for them alone`, async (t) => {
    const w = world(t, { alice: OLD, bob: OLD }), mei: Who = { sub: "bob", email: OLD };
    w.boxes("alice");
    w.boxes("bob");
    const r = await w.save(w.chat("s1", OLD, whose));
    const [theirs, other] = whose === "alice" ? [lin, mei] : [mei, lin];
    assert.deepEqual(w.sealedTo(r.id), [w.device(whose)]);
    assert.deepEqual([await w.sees(theirs), await w.sees(other)], [[r.id], []]);
    assert.match((await w.denies(other, r.id)).body.error, /only the person it is kept for/);
    assert.equal((await w.denies(theirs, r.id)).status, 200);
  });
}

test("a chat whose account is not known, under an email two have had: refused, and said what to do", async (t) => {
  const w = world(t, { alice: OLD, bob: OLD });
  const key = w.chat("s1", OLD, ""), why = /More than one account has used lin@example\.com here.*start a new chat from the app/;
  await assert.rejects(w.save(key), why);
  await assert.rejects(w.secrets.browse(key, { reason: "deploy" }), why);
  await assert.rejects(w.secrets.ask(key, { item: "API", reason: "deploy" }), why);
  assert.match(w.secrets.plainNote(key).unknown, why, "secret_list says so");
  assert.deepEqual(w.secrets.listings(key), []);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM vault_requests").get()!.n, 0);

  const one = world(t, { alice: OLD, bob: MEI });
  one.boxes("alice");
  assert.equal((await one.save(one.chat("s1", OLD, ""))).ownerSub, "alice", "the only one known");
});

test("who changed their email answers a listing their own chat asks for", async (t) => {
  const w = world(t, { alice: OLD, bob: MEI }), mei: Who = { sub: "bob", email: MEI };
  await w.secrets.browse(w.chat("s1", NEW, "alice"), { reason: "deploy" });
  const id = (w.db.prepare("SELECT id FROM vault_requests").get() as { id: string }).id;
  assert.deepEqual([await w.sees(lin), await w.sees(mei)], [[id], []]);
  assert.equal((await w.denies(mei, id)).status, 409);
  assert.equal((await w.denies(lin, id)).status, 200);
});

test("another account known by its device alone, or a record of the devices that is damaged or cannot be read: refused", async (t) => {
  const asked = (seen: ReturnType<SeenAccounts>) => {
    const w = world(t, { alice: OLD, bob: MEI });
    w.boxes("alice");
    w.plain.accounts.seen = () => seen;
    return w;
  };
  const two = asked({ rows: [{ ws: WS, sub: "bob", email: OLD, at: 5 }], lost: false });
  await assert.rejects(two.save(two.chat("s1", OLD, "")), /More than one account has used lin@example\.com/);
  const damaged = asked({ rows: [], lost: true });
  await assert.rejects(damaged.save(damaged.chat("s1", OLD, "")), /was damaged.*start a new chat/);
  assert.equal((await damaged.save(damaged.chat("s2", OLD, "alice"))).ownerSub, "alice", "a chat that says its account asks nothing of that record");
  const unread = asked(null);
  await assert.rejects(unread.save(unread.chat("s1", OLD, "")), /could not read which accounts came to it.*try again/);
});

test("a request of a station from before, which says an email alone", async (t) => {
  const w = world(t, { alice: OLD, bob: MEI }), mei: Who = { sub: "bob", email: MEI };
  w.boxes("alice");
  const { id } = await w.save(w.chat("s1", OLD, "alice"));
  w.fromBefore(id);
  assert.deepEqual([await w.sees(lin), await w.sees(mei)], [[id], []], "found under the email the lock has");
  assert.equal((await w.denies(mei, id)).status, 409);
  assert.equal((await w.denies(lin, id)).status, 200);

  // Under one two members have, and nothing here says whose: nobody's.
  const two = world(t, { alice: OLD, bob: OLD });
  two.boxes("alice");
  const shared = await two.save(two.chat("s1", OLD, "alice"));
  two.fromBefore(shared.id);
  assert.deepEqual(await two.sees(lin), []);
  assert.equal((await two.denies(lin, shared.id)).status, 409);
});

test("a request of a station from before, decided before anything was read: by the account that comes with its email now", async (t) => {
  const w = world(t, { alice: NEW, bob: MEI });
  w.boxes("alice");
  const { id } = await w.save(w.chat("s1", OLD, "alice"));
  w.fromBefore(id);
  assert.equal((await w.denies({ sub: "bob", email: MEI }, id)).status, 409);
  assert.equal((await w.denies({ sub: "alice", email: OLD }, id)).status, 200);
});

test("a secret kept before its owner had a device for it is sealed to theirs alone as it comes", async (t) => {
  const w = world(t, { alice: OLD, bob: OLD });
  const { id } = await w.save(w.chat("s1", OLD, "alice"));
  assert.deepEqual(w.sealedTo(id), []);
  w.boxes("bob");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sealedTo(id), [], "not to Mei's, whose email the request says");
  w.boxes("alice");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sealedTo(id), [w.device("alice")]);
});

test("the uses of other workspaces' secrets, under every email the account came with", async (t) => {
  const w = world(t, { alice: OLD, bob: OLD });
  w.chat("s1", OLD, "");
  const put = (id: string, owner: string, ownerSub: Sub, at: number) => w.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, ?, 's1', 'granted', ?)")
    .run(WS, id, JSON.stringify({ id, ws: WS, session: "s1", vault: "v_p", item: "i_1", mode: "proxy", hosts: [], at, status: "granted", owner, ownerSub, cross: { workspace: "w2" } }));
  put("r_1", OLD, "alice", 10);
  put("r_2", OLD, "bob", 20);
  put("r_3", NEW, "alice", 30);
  const ids = async (who: Who) => (await w.ask(who, "GET", "/vault/cross-uses")).body.uses.map((u: { request: string }) => u.request);
  assert.deepEqual(await ids(lin), ["r_3", "r_1"], "latest first");
  assert.deepEqual(await ids({ sub: "bob", email: OLD }), ["r_2"]);
});

test("a secret waiting for its owner's device is handed over with whose it is, and never sealed to another's", async (t) => {
  const w = world(t, { alice: OLD, bob: OLD });
  w.boxes("alice");
  const { id } = await w.save(w.chat("s1", OLD, "alice"));
  const carried = JSON.parse(JSON.stringify(w.secrets.carried()));
  assert.deepEqual(carried.unsaved[0][2], [{ ws: WS, owner: OLD, sub: "alice" }]);
  const next = w.made();
  next.carry(carried);
  w.boxes("bob", next);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sealedTo(id), [w.device("alice")], "not to Mei's device, whose email the request says");
});

test("a secret handed over before its owner's device was known is sealed to theirs alone by the next process", async (t) => {
  const w = world(t, { alice: OLD, bob: OLD });
  const { id } = await w.save(w.chat("s1", OLD, "alice"));
  const carried = JSON.parse(JSON.stringify(w.secrets.carried()));
  // (both devices came while no process heard them)
  w.boxes("bob", null);
  w.boxes("alice", null);
  w.made().carry(carried);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sealedTo(id), [w.device("alice")]);
});

test("a vault started over takes back what waits for its account alone", async (t) => {
  const w = world(t, { alice: OLD, bob: OLD });
  w.boxes("alice");
  w.boxes("bob");
  const hers = await w.save(w.chat("s1", NEW, "alice")), other = await w.save(w.chat("s2", OLD, "bob"));
  const taken = zeroLeakCleanupInTx(w.db, WS, "alice", w.secrets.requestOwners(WS), { gen: 1, from: "a", to: "b", device: w.device("alice") } as never, "h", AT);
  assert.deepEqual(taken.map((r) => r.id), [hers.id]);
  w.secrets.applyResetCleanup(WS, "alice", taken);
  assert.deepEqual(w.secrets.carried().unsaved.map(([id]) => id), [other.id], "the other's waits on");
});
