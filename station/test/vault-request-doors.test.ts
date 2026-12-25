// What a station from before left says its owner's email alone (vault/request-accounts.ts `RequestOwners`): whoever has
// that email now sees, decides, is sealed and takes back nothing of it, unless it is known theirs alone. Each step is a
// member's own request to the vault's routes. The Pion station's twin: host_vault `request_doors_test.pion`.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { LockState } from "../../shared/lock.ts";
import type { Request } from "../src/vault/crypto.ts";
import { TAG } from "../src/vault/crypto.ts";
import type { SeenAccounts } from "../src/vault/plain-accounts.ts";
import { AT, MEI, NEW, OLD, type Sub, WS, type Who, lin, world } from "./vault-accounts-world.ts";

type World = ReturnType<typeof world>;
/// Security mode off: the members' own locks.
const PERSONAL = (l: LockState): LockState => ({ ...l, genesis: "" });
const mei: Who = { sub: "bob", email: OLD };
const ONLY = "only the person it is kept for decides it", ONLY_BROWSE = "only the owner's device in the lock may answer a browse request";
const NOTHING = { sees: [], keeps: ONLY, lists: ONLY_BROWSE, sealed: [], refuses: [ONLY, ONLY, ONLY], left: ["pending", "pending", "pending"] };

/// A secret to keep that no device has yet, a listing and a use of another workspace's, asked in a chat of Lin's as she
/// had lin@example.com, by a station from before. `known`: whether the chat says whose it was.
async function leftByBefore(w: World, known = true): Promise<string[]> {
  w.chat("s1", OLD, "alice");
  const save = (await w.save("s1")).id;
  await w.secrets.browse("s1", { reason: "deploy" });
  const browse = (w.db.prepare("SELECT id FROM vault_requests WHERE id <> ?").get(save) as { id: string }).id;
  const cross: Partial<Request> = { id: "r_cross", ws: WS, session: "s1", chat: "", vault: "v_p", item: "i_1", mode: "proxy", hosts: [], reason: "x", box: "", at: AT / 1000, status: "pending", owner: OLD, cross: { workspace: "w2" } as never };
  w.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'r_cross', 's1', 'pending', ?)").run(WS, JSON.stringify(cross));
  for (const id of [save, browse]) w.fromBefore(id);
  if (!known) w.db.exec("DELETE FROM session_creators; DELETE FROM vault_plain_emails");
  return [save, browse, "r_cross"];
}

/// Every step of `who` on them, in the order a device makes them, and how they stand after.
async function tries(w: World, who: Who, [save, browse, cross]: string[]) {
  const said = async (path: string, body: unknown) => { const a = await w.ask(who, "POST", path, body); return a.status === 200 ? "done" : a.body.error; };
  const listing = { sourceWs: "w2", sourceWsName: "Other", vault: "v_p", vaultName: "Personal", item: "i_1", listing: { name: "GH", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] } };
  const sees = (await w.sees(who)).filter((id) => [save, browse, cross].includes(id));
  const keeps = await said("/vault/saves", { request: save, vault: "v_mei" });
  const lists = await said("/vault/browses", w.signed({ v: 1, ws: WS, request: browse, items: [listing], at: AT / 1000 }, TAG.browse, who.sub));
  await w.putsBox(who);
  const refuses: string[] = [];
  for (const id of [save!, browse!, cross!]) { const a = await w.denies(who, id); refuses.push(a.status === 200 ? "done" : a.body.error); }
  return { sees, keeps, lists, sealed: w.sealedTo(save!), refuses, left: [save!, browse!, cross!].map(w.status) };
}

for (const roster of [OLD, MEI]) {
  test(`who was given another's email, in the lock under ${roster}: nothing asked of that one before is theirs`, async (t) => {
    const w = world(t, { alice: OLD, bob: roster });
    assert.deepEqual(await tries(w, mei, await leftByBefore(w)), NOTHING);
  });
}

const row = (sub: Sub) => ({ ws: WS, sub, email: OLD, at: 5 });
const RECORDS: Record<string, { seen?: ReturnType<SeenAccounts>; chat?: boolean }> = {
  "a device": { seen: { rows: [row("alice")], lost: false } },
  "a chat": { chat: true },
  "nothing that can be told: the record of the devices is damaged": { seen: { rows: [], lost: true } },
  "nothing that can be told: the record of the devices cannot be read": { seen: null },
};
for (const [by, r] of Object.entries(RECORDS)) {
  test(`the lock has the email for its new holder alone; the one before is known by ${by}`, async (t) => {
    const w = world(t, { alice: NEW, bob: OLD });
    const left = await leftByBefore(w, r.chat === true);
    if (r.seen !== undefined) w.plain.accounts.seen = () => r.seen!;
    assert.deepEqual(await tries(w, mei, left), NOTHING);
  });
}

test("what a station from before left is still its account's where that alone ever had the email", async (t) => {
  const w = world(t, { alice: OLD, bob: MEI });
  const left = await leftByBefore(w);
  assert.deepEqual((await w.sees(lin)).toSorted(), left.toSorted());
  await w.putsBox(lin);
  assert.deepEqual(w.sealedTo(left[0]!), [w.device("alice")]);
  for (const id of left) assert.equal((await w.denies(lin, id)).status, 200);
});

for (const roster of [OLD, MEI]) {
  test(`who was given another's email starts their vault over, in the lock under ${roster}: what waits for that one waits on`, async (t) => {
    const w = world(t, { alice: OLD, bob: roster }, PERSONAL);
    const left = await leftByBefore(w), next = w.takesUp(w.secrets);
    const a = await w.startsOver(mei);
    assert.deepEqual([a.status, a.body.cancelled], [200, []], JSON.stringify(a.body));
    assert.deepEqual([left.map(w.status), next.carried().unsaved.map(([id]) => id)], [["pending", "pending", "pending"], [left[0]]]);
  });
}

test("who starts their own vault over takes back what a station from before left of theirs", async (t) => {
  const w = world(t, { alice: OLD, bob: MEI }, PERSONAL);
  const left = await leftByBefore(w), next = w.takesUp(w.secrets);
  assert.equal((await w.startsOver(lin)).status, 200);
  assert.deepEqual([left.map(w.status), next.carried().unsaved], [["withdrawn", "withdrawn", "withdrawn"], []]);
});

test("a vault its members share: to rename or delete there is asked of each, and one's own vault started over takes none back", async (t) => {
  const w = world(t, { alice: OLD, bob: MEI }, PERSONAL), bob: Who = { sub: "bob", email: MEI };
  w.vaults.putVault({ v: 1, ws: WS, id: "v_shared", seq: 0, scope: "workspace", owner: "alice", name: "Team", members: ["alice", "bob"], epoch: 1, keys: [] } as never);
  for (const [id, name] of [["i_1", "API"], ["i_2", "DB"]]) w.vaults.putItem({ v: 1, ws: WS, vault: "v_shared", id, version: 1, epoch: 1, listing: { name, kind: "token", modes: ["proxy"], hosts: ["api.example.com"] } } as never);
  w.chat("s1", OLD, "alice");
  await w.secrets.describe("s1", { item: "API", about: "Deploys", reason: "clearer" });
  await w.secrets.remove("s1", { item: "DB", reason: "unused" });
  const ids = (w.db.prepare("SELECT id FROM vault_requests ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  assert.equal(ids.length, 2);
  assert.deepEqual([(await w.sees(lin)).toSorted(), (await w.sees(bob)).toSorted()], [ids, ids]);
  assert.equal((await w.startsOver(lin)).status, 200);
  assert.deepEqual([ids.map(w.status), (await w.sees(bob)).toSorted()], [["pending", "pending"], ids]);
});

test("security mode off, one whose own lock is not heard yet: refuses what is kept for them, never another's under the same email", async (t) => {
  const unheard = (l: LockState): LockState => ({ ...l, genesis: "", members: new Map([...l.members].filter(([sub]) => sub === "alice")), devices: new Map([...l.devices].filter(([, d]) => d.sub === "alice")) });
  const w = world(t, { alice: OLD, bob: OLD }, unheard);
  for (const id of await leftByBefore(w, false)) assert.deepEqual([(await w.denies(mei, id)).body.error, w.status(id)], [ONLY, "pending"]);

  const own = world(t, { alice: NEW, bob: OLD }, unheard);
  const [save, browse, cross] = await leftByBefore(own, false) as [string, string, string];
  // (one says his account, under an email he has no more; the others an email alone, which no other had)
  own.db.prepare("UPDATE vault_requests SET body = json_set(body, '$.ownerSub', 'bob', '$.owner', 'mei.before@example.com') WHERE id = ?").run(save);
  for (const id of [save, browse, cross]) assert.equal((await own.denies(mei, id)).status, 200);

  // (where another may have had it, which the record of the devices cannot tell: not his to refuse)
  const damaged = world(t, { alice: NEW, bob: OLD }, unheard);
  const left = await leftByBefore(damaged, false);
  damaged.plain.accounts.seen = () => ({ rows: [], lost: true });
  assert.equal((await damaged.denies(mei, left[1]!)).body.error, ONLY);
});

test("no lock held here: a listing is asked of the chat's account, and refused where that cannot be told", async (t) => {
  const asked = async (seen: ReturnType<SeenAccounts>, sub: string) => {
    const w = world(t, { alice: OLD, bob: MEI }, () => null);
    w.plain.accounts.seen = () => seen;
    await w.secrets.browse(w.chat("s1", OLD, sub), { reason: "deploy" });
    return w.request((w.db.prepare("SELECT id FROM vault_requests").get() as { id: string }).id).ownerSub;
  };
  await assert.rejects(asked({ rows: [row("alice"), row("bob")], lost: false }, ""), /More than one account has used lin@example\.com/);
  await assert.rejects(asked({ rows: [], lost: true }, ""), /was damaged/);
  await assert.rejects(asked(null, ""), /could not read which accounts came to it/);
  assert.equal(await asked({ rows: [row("alice")], lost: false }, ""), "alice");
  assert.equal(await asked({ rows: [row("alice"), row("bob")], lost: false }, "bob"), "bob", "a chat that says its account");
});
