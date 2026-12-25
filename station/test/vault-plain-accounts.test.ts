// Whose a plain library is, by account and never by email (vault/plain-accounts.ts). Lin (`acct-lin`) saved under
// lin@example.com and changed to lin.new@example.com; Mei (`acct-mei`) was given lin@example.com after that. Every
// member's step goes through the vault's routes, as a device's request does; every agent's through `Secrets`. The Pion
// station's twin: host_vault `plain_accounts_test.pion`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { routes as requestRoutes } from "../src/api/routes/vault-requests.ts";
import type { Request } from "../src/api/request.ts";
import { SeenDevices } from "../src/mesh/seen-devices.ts";
import { Refused } from "../src/mesh/bus.ts";
import { VaultModule } from "../src/move/vault.ts";
import { type SeenAccounts, parkedName } from "../src/vault/plain-accounts.ts";
import { type PlainItem, PLAIN, PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

const WS = "w1", OLD = "lin@example.com", NEW = "lin.new@example.com", ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZZ", VALUE = "sk_made_up";
type Who = { sub: string; email: string };
const linOld: Who = { sub: "acct-lin", email: OLD }, linNew: Who = { sub: "acct-lin", email: NEW }, mei: Who = { sub: "acct-mei", email: OLD };

const itemOf = (id = ITEM, version = 0, more: Record<string, unknown> = {}) =>
  ({ id, version, kind: "token", name: "API", fields: { value: VALUE }, notes: "", listing: { name: "API", kind: "token", modes: ["proxy"], hosts: ["api.example.com"], ...more }, at: 10 });

function world(t: TestContext, seen: ReturnType<SeenAccounts> = { rows: [], lost: false }) {
  const dir = mkdtempSync(join(tmpdir(), "vault-plain-accounts-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  db.exec(`CREATE TABLE sessions (key TEXT PRIMARY KEY, ws TEXT);
    CREATE TABLE session_creators (session_key TEXT PRIMARY KEY, email_lower TEXT, sub TEXT NOT NULL, initial_folder TEXT);`);
  const plain = new PlainStore(db);
  const known = { now: seen };
  plain.accounts.seen = () => known.now;
  const starters = new Map<string, string>();
  const hub = {
    store: {
      getSession: (k: string) => (starters.has(k) ? { key: k, ws: WS, workspace: "/tmp" } : null),
      starter: (k: string) => starters.get(k) ?? null, participants: () => new Map(), latestThread: () => null, withdrawCard: () => true, subscribe: () => () => {},
    },
    notify: () => {},
  };
  const secrets = new Secrets({ db, vaults: new VaultStore(db), plain, home: () => WS, hub: hub as never, data: dir, lock: () => null, now: () => 1_000_000, title: () => "chat" });
  t.after(() => secrets.close());
  const told: unknown[] = [];
  const routes = requestRoutes({ secrets, plain, lock: () => null, events: { tell: (_n: string, _d: unknown, _k: string, to: unknown) => told.push(to) } as never });
  const w = {
    db, plain, secrets, told, known,
    async ask(who: Who, method: string, path: string, body: unknown = {}, query: [string, string][] = []): Promise<{ status: number; body: any }> {
      const route = routes.find((r) => r.method === method && r.pattern.test(path)) ?? assert.fail(`no route ${method} ${path}`);
      const r = { method, path, query, headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: { ...who, workspace: WS, role: "member", device: `d-${who.sub}` }, lang: "en" } as unknown as Request;
      const a = await route.handle(r, route.pattern.exec(path)!.slice(1));
      return { status: a.status, body: JSON.parse(String(a.body)) };
    },
    /// Whether `who` reads an item; its list says the same, and a refusal nothing of the value.
    async reads(who: Who, id = ITEM): Promise<boolean> {
      const one = await w.ask(who, "GET", "/vault/plain/item", {}, [["id", id]]);
      const list = await w.ask(who, "GET", "/vault/plain");
      const read = one.status === 200;
      assert.equal(list.body.items.some((i: PlainItem) => i.id === id), read);
      assert.equal(JSON.stringify(one.body).includes(VALUE), read);
      return read;
    },
    /// An item a station from before kept: by an email alone.
    legacy(more: Record<string, unknown> = {}) { plain.put({ ...itemOf(ITEM, 0, more), ws: WS, owner: OLD } as unknown as PlainItem); },
    chat(key: string, email: string, sub: string) {
      starters.set(key, email);
      db.prepare("INSERT INTO sessions VALUES (?, ?)").run(key, WS);
      if (sub !== "") db.prepare("INSERT INTO session_creators (session_key, email_lower, sub) VALUES (?, ?, ?)").run(key, email, sub);
    },
    owner(id = ITEM): string {
      const row = db.prepare("SELECT owner, body FROM vault_plain WHERE ws = ? AND id = ?").get(WS, id) as { owner: string; body: string };
      assert.equal(JSON.parse(row.body).owner, row.owner, "the row and its body name one owner");
      return row.owner;
    },
  };
  return w;
}

test("email change: an account finds its own items under its new email, and with an old credential after it", async (t) => {
  const w = world(t);
  assert.equal((await w.ask(linOld, "PUT", "/vault/plain", itemOf())).status, 200);
  assert.ok(await w.reads(linNew));
  assert.equal(w.owner(), NEW, "a station from before finds it under the new email too");
  assert.ok(await w.reads(linOld));
  assert.equal(w.owner(), NEW, "an old credential does not take the name back");
  assert.equal((await w.ask(linOld, "PUT", "/vault/plain", itemOf(ITEM, 1))).status, 200);
  assert.deepEqual(w.told, [{ workspace: WS, subs: ["acct-lin"] }, { workspace: WS, subs: ["acct-lin"] }], "told to the account's devices, whatever email each came with");
});

for (const changed of [true, false]) {
  test(`another account given the old email reads, writes and deletes nothing of the first one's (Lin ${changed ? "came" : "did not come yet"} with the new one)`, async (t) => {
    const w = world(t);
    await w.ask(linOld, "PUT", "/vault/plain", itemOf());
    assert.equal((await w.ask(linOld, "PUT", "/vault/plain/lasts", { lasts: "once", at: 5 })).status, 200);
    if (changed) assert.ok(await w.reads(linNew));
    assert.equal(await w.reads(mei), false);
    assert.deepEqual((await w.ask(mei, "GET", "/vault/plain")).body, { items: [], locked: false }, "nor its default");
    assert.equal((await w.ask(mei, "PUT", "/vault/plain", itemOf(ITEM, 1))).status, 404);
    assert.equal((await w.ask(mei, "PUT", "/vault/plain", { ...itemOf(ITEM, 1), name: "", fields: {}, deleted: true })).status, 404);
    assert.notEqual(w.owner(), OLD, "nor by a station from before, which goes by the name");
    const own = "i_01HYYYYYYYYYYYYYYYYYYYYYYY";
    assert.equal((await w.ask(mei, "PUT", "/vault/plain", itemOf(own))).status, 200, "the email's new account has a library of its own");
    assert.ok(await w.reads(linOld));
    assert.ok(await w.reads(linNew));
    assert.equal(await w.reads(linNew, own), false);
    assert.ok(await w.reads(mei, own));
    assert.equal((await w.ask(linNew, "GET", "/vault/plain")).body.lasts, "once", "the default goes along");
  });
}

for (const by of ["a chat", "a device"]) {
  test(`kept from before, one account known with the email by ${by}: given to it as the station starts`, async (t) => {
    const w = world(t);
    w.legacy();
    if (by === "a chat") w.chat("s1", OLD, "acct-lin");
    if (by === "a device") w.known.now = { rows: [{ ws: WS, sub: "acct-lin", email: OLD, at: 1 }], lost: false };
    w.plain.accounts.settle();
    // (what said so may be gone later)
    w.db.exec("DELETE FROM session_creators");
    assert.equal(await w.reads(mei), false);
    assert.ok(await w.reads(linNew));
  });
}

test("kept from before, several accounts known with the email: given to nobody, kept, and said what to do", async (t) => {
  const w = world(t);
  w.legacy();
  w.chat("s1", OLD, "acct-lin");
  w.chat("s2", OLD, "acct-mei");
  for (let i = 0; i < 2; i++) w.plain.accounts.settle();
  for (const who of [linOld, mei, linNew]) {
    assert.equal(await w.reads(who), false);
    const { held } = (await w.ask(who, "GET", "/vault/plain")).body;
    assert.equal(held.count, 1);
    assert.match(held.why, /save them again/);
    assert.match((await w.ask(who, "GET", "/vault/plain/item", {}, [["id", ITEM]])).body.error, /save them again/);
  }
  assert.equal((await w.ask({ sub: "acct-kai", email: "kai@example.com" }, "GET", "/vault/plain")).body.held, undefined);
  assert.match(w.owner(), /@account\.invalid$/);
  assert.deepEqual(w.secrets.listings("s2"), []);
  assert.match(w.secrets.plainNote("s2").held, /save them again/);
});

test("kept from before, nobody known with the email: the first account that comes with it, and no other after", async (t) => {
  const w = world(t);
  w.legacy();
  w.plain.accounts.settle();
  assert.ok(await w.reads(linOld));
  assert.equal(await w.reads(mei), false);
  assert.ok(await w.reads(linNew));
});

test("the record of who came here cannot be read: nothing is given or changed, and what it says counts once it can", async (t) => {
  const w = world(t, null);
  w.legacy();
  w.chat("s-mei", OLD, "acct-mei");
  assert.throws(() => w.plain.accounts.settle(), /try again/);
  for (const [path, query] of [["/vault/plain", []], ["/vault/plain/item", [["id", ITEM]]]] as [string, [string, string][]][]) {
    const a = await w.ask(mei, "GET", path, {}, query);
    assert.deepEqual([a.status, a.body.code], [503, "vault_unavailable"]);
    assert.match(a.body.error, /open the app again in a moment, then try again/);
  }
  assert.deepEqual(w.secrets.listings("s-mei"), [], "nor to a chat of whoever has the email now");
  assert.equal(w.owner(), OLD, "nothing given meanwhile");
  w.db.exec("DELETE FROM session_creators");
  w.known.now = { rows: [{ ws: WS, sub: "acct-lin", email: OLD, at: 1 }, { ws: WS, sub: "acct-mei", email: "mei@example.com", at: 2 }], lost: false };
  assert.equal(await w.reads(mei), false);
  assert.ok(await w.reads(linNew), "Lin's, as it says");
});

test("the record of who came here damaged: a library no account has is given to nobody, for that reason, and stays so", async (t) => {
  const w = world(t, { rows: [{ ws: WS, sub: "acct-mei", email: OLD, at: 9 }], lost: true });
  w.legacy();
  w.chat("s-old", OLD, "");
  assert.equal(await w.reads(mei), false);
  // (nothing tells of it any more but the store)
  w.known.now = { rows: [{ ws: WS, sub: "acct-mei", email: OLD, at: 9 }], lost: false };
  w.plain.accounts.settle();
  for (const who of [mei, linOld]) assert.equal(await w.reads(who), false);
  const { held } = (await w.ask(mei, "GET", "/vault/plain")).body;
  assert.equal(held.count, 1);
  assert.match(held.why, /record of which accounts used that email was damaged/);
  assert.doesNotMatch(held.why, /more than one account/);
  assert.deepEqual(w.secrets.listings("s-old"), []);
  assert.notEqual(w.owner(), OLD, "nor by a station from before");
});

test("the record of who came here damaged: a chat's own record of one account still says whose a library is", async (t) => {
  const w = world(t, { rows: [], lost: true });
  w.legacy();
  w.chat("s1", OLD, "acct-lin");
  w.plain.accounts.settle();
  assert.equal(await w.reads(mei), false);
  assert.ok(await w.reads(linNew));
});

const seenFile = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "vault-seen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "seen.json");
};
const rowOf = (sub: string, email: string, device: string) => ({ workspace: WS, sub, email, role: null, device, base: null, kind: null, label: null, first_seen: 1, last_seen: 1 });

test("a file of who came here that cannot be read is not written over, and is read again at the next use", async (t) => {
  const path = seenFile(t);
  assert.deepEqual(new SeenDevices(path).accounts(), { rows: [], lost: false }, "no file: nobody came yet");
  mkdirSync(path);
  const seen = new SeenDevices(path);
  seen.saw(100, { workspace: WS, sub: "acct-mei", email: OLD }, "d2", null, null);
  await seen.written();
  assert.equal(seen.accounts(), null, "unknown still, whatever came meanwhile");
  await seen.written();
  rmdirSync(path);
  writeFileSync(path, JSON.stringify([rowOf("acct-lin", OLD, "d1")]));
  assert.equal(seen.accounts(), null);
  await seen.written();
  assert.deepEqual(seen.accounts()!.rows.map((r) => r.sub), ["acct-lin", "acct-mei"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).map((r: { sub: string }) => r.sub), ["acct-lin", "acct-mei"], "the file's own kept, with who came meanwhile");
});

test("a damaged file of who came here is set aside, said so from then on, and begun again", async (t) => {
  const path = seenFile(t);
  writeFileSync(path, "[{");
  const seen = new SeenDevices(path);
  assert.deepEqual(seen.accounts(), { rows: [], lost: true });
  assert.equal(readFileSync(`${path}.corrupt`, "utf8"), "[{");
  assert.equal(existsSync(path), false);
  seen.saw(100, { workspace: WS, sub: "acct-lin", email: "Lin@Example.com" }, "d1", null, null);
  await seen.written();
  assert.deepEqual(new SeenDevices(path).accounts(), { rows: [{ ws: WS, sub: "acct-lin", email: OLD, at: 100 }], lost: true });
});

test("the emails an account came with before are kept in the file and told to nobody", async (t) => {
  const path = seenFile(t);
  const seen = new SeenDevices(path);
  seen.saw(100, { workspace: WS, sub: "acct-lin", email: OLD }, "d1", null, null);
  seen.saw(105, { workspace: WS, sub: "acct-lin", email: NEW }, "d1", null, null);
  await seen.written();
  const again = new SeenDevices(path);
  assert.deepEqual(again.accounts()!.rows, [{ ws: WS, sub: "acct-lin", email: NEW, at: 105 }, { ws: WS, sub: "acct-lin", email: OLD, at: 0 }]);
  assert.doesNotMatch(JSON.stringify(again.of(WS, 110, "acct-lin", true)), /emails_before|lin@example/);
});

test("an agent is given only what the account that started its chat saved", async (t) => {
  const w = world(t);
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  w.chat("s-lin", OLD, "acct-lin");
  await w.ask(mei, "GET", "/vault/plain");
  w.chat("s-mei", OLD, "acct-mei");
  w.chat("s-old", OLD, "");
  const listed = (s: string) => w.secrets.listings(s).map((l) => l.item);
  assert.deepEqual(listed("s-lin"), [ITEM], "before Lin comes with the new email");
  assert.deepEqual(listed("s-mei"), []);
  await assert.rejects(w.secrets.ask("s-mei", { item: ITEM, reason: "x" }), /No secret named/);
  assert.deepEqual(listed("s-old"), []);
  await assert.rejects(w.secrets.ask("s-old", { item: ITEM, reason: "x" }), /start a new chat/);
  assert.match(w.secrets.plainNote("s-old").unknown, /start a new chat/);
  await assert.rejects(w.secrets.save("s-old", { name: "N", kind: "token", value: "v", reason: "x", cwd: "" }), /start a new chat/);
  assert.ok(await w.reads(linNew));
  assert.deepEqual(listed("s-lin"), [ITEM], "and after");
});

test("what waits for an account's word, its grants and its uses stay its own across a change of email", async (t) => {
  const w = world(t);
  w.chat("s-lin", OLD, "acct-lin");
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  const post = (who: Who, path: string, body: unknown) => w.ask(who, "POST", `/vault/plain/${path}`, body);
  const waiting = async (who: Who) => (await w.ask(who, "GET", "/vault/requests")).body.requests as { id: string; describe?: unknown; remove?: unknown; save?: unknown }[];
  await w.secrets.ask("s-lin", { item: ITEM, reason: "x" });
  await w.secrets.ask("s-lin", { item: ITEM, reason: "y" });
  const [first, second] = await waiting(linOld);
  assert.equal((await post(linOld, "grants", { request: first!.id, scope: "hour", timeout: { kind: "idle", seconds: 3600 } })).status, 200);
  await w.secrets.describe("s-lin", { item: ITEM, name: "API 2", reason: "x" });
  await w.secrets.save("s-lin", { name: "N", kind: "token", value: "v", hosts: ["api.example.com"], reason: "x", cwd: "" });

  assert.deepEqual(await waiting(mei), []);
  const all = await waiting(linNew);
  assert.equal(all.length, 3, "all still wait for Lin");
  const named = all.find((r) => r.describe)!, kept = all.find((r) => r.save)!;
  for (const [path, id] of [["grants", second!.id], ["denials", second!.id], ["described", named.id], ["saves", kept.id]] as const) {
    assert.equal((await post(mei, path, { request: id, scope: "once" })).status, 409, path);
  }
  // The grant given before the change is Lin's to see and to take back, never Mei's, and still used by the chat.
  const grants = async (who: Who) => (await w.ask(who, "GET", "/vault/grants")).body.grants.map((g: { id: string }) => g.id);
  assert.deepEqual([await grants(linNew), await grants(linOld), await grants(mei)], [[first!.id], [first!.id], []]);
  assert.equal(typeof w.secrets.keeper.usable("s-lin", first!.id), "object");
  assert.equal((await post(mei, "grants/amend", { request: first!.id, kind: "grant", scope: "chat" })).status, 404);
  assert.equal((await post(mei, "grants/revoke", { request: first!.id, kind: "grant" })).status, 404);
  assert.equal((await post(linNew, "described", { request: named.id })).status, 200);
  assert.equal((await post(linNew, "saves", { request: kept.id })).status, 200);
  assert.equal((await post(linNew, "denials", { request: second!.id })).status, 200);
  assert.equal((await post(linNew, "grants/revoke", { request: first!.id, kind: "grant" })).status, 200);
  const uses = async (who: Who) => (await w.ask(who, "GET", "/vault/uses", {}, [["vault", PLAIN]])).body.uses.length;
  assert.deepEqual([await uses(linNew), await uses(mei)], [2, 0]);
  await w.secrets.remove("s-lin", { item: ITEM, reason: "x" });
  const [gone] = await waiting(linNew);
  assert.equal((await post(mei, "removed", { request: gone!.id })).status, 409);
  assert.equal((await post(linNew, "removed", { request: gone!.id })).status, 200);
});

test("a grant carried from the process before, held there under the old name, is never the email's new account's", async (t) => {
  const w = world(t);
  w.chat("s-lin", OLD, "acct-lin");
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  await w.secrets.ask("s-lin", { item: ITEM, reason: "x" });
  const [r] = (await w.ask(linOld, "GET", "/vault/requests")).body.requests;
  await w.ask(linOld, "POST", "/vault/plain/grants", { request: r.id, scope: "chat", timeout: { kind: "idle", seconds: 3600 } });
  const carried = structuredClone(w.secrets.carried());
  const row = w.db.prepare("SELECT ws, id, session, body FROM vault_grants").get() as Record<string, string>;
  w.secrets.keeper.end("s-lin");
  await w.ask(mei, "GET", "/vault/plain");
  // (the process before wrote it once more, as it held it)
  w.db.prepare("INSERT INTO vault_grants (ws, id, session, body) VALUES (?, ?, ?, ?)").run(row.ws!, row.id!, row.session!, row.body!);
  w.secrets.carry(carried);
  assert.deepEqual((await w.ask(mei, "GET", "/vault/grants")).body.grants, []);
  assert.equal((await w.ask(mei, "POST", "/vault/plain/grants/revoke", { request: r.id, kind: "grant" })).status, 404);
});

test("an item open to the workspace stays an owner's or admin's alone to change, whoever its account is", async (t) => {
  const w = world(t);
  w.legacy({ scope: "workspace" });
  assert.ok(await w.reads(linOld));
  assert.ok(await w.reads(linNew));
  assert.equal(await w.reads(mei), false);
  assert.equal(w.plain.item(WS, ITEM)?.listing && (w.plain.item(WS, ITEM)!.listing as { scope?: string }).scope, "workspace");
  assert.equal((await w.ask(linNew, "PUT", "/vault/plain", itemOf(ITEM, 1))).status, 403);
});

test("a library moved from another station goes to its account here, never to who has its email now", async (t) => {
  const from = world(t), to = world(t), old = world(t);
  await from.ask(linOld, "PUT", "/vault/plain", itemOf());
  await from.ask(mei, "GET", "/vault/plain");
  const moduleOf = (w: ReturnType<typeof world>, ask: (r: any) => Promise<any>) => {
    const data = mkdtempSync(join(tmpdir(), "vault-move-"));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    return new VaultModule({ data, owners: () => [], plain: w.plain, vaults: { vaults: () => [] } as never, ask: (_s, r) => ask(r) });
  };
  const there = moduleOf(to, async () => ({}));
  await to.ask(mei, "GET", "/vault/plain");
  const id = `vault:${from.owner()}@${WS}`;
  for (let i = 0; i < 2; i++) await moduleOf(from, (r) => there.answer(structuredClone(r))).move({ module: "vault", id, label: "", needs: [] }, "st2");
  assert.equal(await to.reads(mei), false);
  assert.ok(await to.reads(linNew));
});

const moverOf = (t: TestContext, w: ReturnType<typeof world>, ask: (r: any) => Promise<any> = async () => ({})) => {
  const data = mkdtempSync(join(tmpdir(), "vault-move-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  return { data, module: new VaultModule({ data, owners: () => [], plain: w.plain, vaults: { vaults: () => [] } as never, ask: (_s, r) => ask(r) }) };
};
const OTHER = "i_01HXXXXXXXXXXXXXXXXXXXXXXX";
const sent = (more: Record<string, unknown>) => ({ method: "move.vault.put", ws: WS, owner: OLD, plain: [{ ...itemOf(OTHER), ws: WS, owner: OLD }], ...more });

test("a library from a station that does not say whose it is is refused before anything is written, and stays there", async (t) => {
  const w = world(t), from = world(t);
  await w.ask(mei, "PUT", "/vault/plain", itemOf());
  const there = moverOf(t, w);
  for (let i = 0; i < 2; i++) await assert.rejects(there.module.answer(sent({})), (e) => e instanceof Refused && /update that station/.test(e.message));
  assert.equal(w.plain.item(WS, OTHER), null);
  assert.equal(existsSync(join(there.data, "move", "vaults.json")), false);
  // (the source, as one from before says it: its item is not taken for moved, and nothing of it goes)
  from.legacy();
  const mover = moverOf(t, from, ({ plainNone: _, ...r }) => there.module.answer(structuredClone(r))).module;
  const item = { module: "vault", id: `vault:${OLD}@${WS}`, label: "", needs: [] };
  await assert.rejects(mover.move(item, "st2"), /update that station/);
  assert.equal(mover.state(item).state, "here");
  assert.ok(await from.reads(linOld));
});

test("a library no account had where it comes from is settled by all this station knows", async (t) => {
  const from = world(t);
  from.legacy();
  const said = from.plain.accounts.said(WS, OLD);
  assert.deepEqual(said, { plainNone: true }, "it says so");
  for (const known of ["one", "several", "none", "damaged"]) {
    const w = world(t);
    if (known === "one") w.chat("s1", OLD, "acct-lin");
    if (known === "several") w.known.now = { rows: ["acct-lin", "acct-mei"].map((sub) => ({ ws: WS, sub, email: OLD, at: 1 })), lost: false };
    if (known === "damaged") w.known.now = { rows: [], lost: true };
    for (let i = 0; i < 2; i++) await moverOf(t, w).module.answer(sent(said));
    if (known === "none") assert.equal(w.owner(OTHER), OLD, "left under its name");
    assert.equal(await w.reads(mei, OTHER), known === "none", known);
    assert.equal(await w.reads(linNew, OTHER), known === "one", known);
  }
  // (the email another's here already)
  const w = world(t);
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  await w.ask(mei, "GET", "/vault/plain");
  await moverOf(t, w).module.answer(sent(said));
  for (const who of [mei, linOld]) assert.equal(await w.reads(who, OTHER), false, "both had it: nobody's");
});

test("a library that goes to another name while its member's step is under way is not written to under the old one", async (t) => {
  // (who comes meanwhile: whoever was given the email, or its account with the next one)
  for (const comes of [mei, linNew]) {
    const w = world(t);
    w.chat("s-lin", OLD, "acct-lin");
    await w.ask(linOld, "PUT", "/vault/plain", itemOf());
    await w.secrets.ask("s-lin", { item: ITEM, reason: "x" });
    await w.secrets.ask("s-lin", { item: ITEM, reason: "y" });
    await w.secrets.describe("s-lin", { item: ITEM, name: "API 2", reason: "x" });
    await w.secrets.save("s-lin", { name: "N", kind: "token", value: "v", hosts: ["api.example.com"], reason: "x", cwd: "" });
    const waiting = (await w.ask(linOld, "GET", "/vault/requests")).body.requests as { id: string; describe?: unknown; save?: unknown }[];
    const named = waiting.find((r) => r.describe)!.id, kept = waiting.find((r) => r.save)!.id;
    const [given, open] = waiting.filter((r) => !r.describe && !r.save).map((r) => r.id);
    assert.equal((await w.ask(linOld, "POST", "/vault/plain/grants", { request: given, scope: "hour", timeout: { kind: "idle", seconds: 3600 } })).status, 200);
    const name = w.plain.accounts.libraryOf(WS, "acct-lin", OLD);
    assert.equal(name, OLD);
    // (each with the name taken before: by the route, and as `Secrets` is given it)
    await w.ask(comes, "GET", "/vault/plain");
    const at = (f: () => unknown, what: string) => assert.throws(f, (e: { status?: number; message: string }) => e.status === 409 && /try again/.test(e.message), what);
    const before = w.db.prepare("SELECT total_changes() AS n").get();
    for (const [lib, sub] of [[OLD, "acct-lin"], [NEW, "acct-mei"], [w.owner(), ""]] as const) {
      at(() => w.plain.accounts.write(WS, lib, sub, () => assert.fail("written")), "an item, a default");
    }
    // (`Secrets` first finds the request by its owner as it is now: with the present name and another's account)
    const now = w.owner();
    at(() => w.secrets.grantPlain(WS, null, now, { request: open, scope: "once" }, "acct-mei"), "granted");
    at(() => w.secrets.revokeGrantPlain(WS, now, { request: given, kind: "grant" }, "acct-mei"), "a grant ended");
    at(() => w.secrets.amendGrantPlain(WS, now, { request: given, kind: "grant", scope: "chat" }, "acct-mei"), "a grant changed");
    at(() => w.secrets.denyPlain(WS, now, { request: open }, "acct-mei"), "denied");
    at(() => w.secrets.describedPlain(WS, null, now, { request: named }, "acct-mei"), "renamed");
    at(() => w.secrets.savedPlain(WS, null, now, { request: kept }, "acct-mei"), "saved");
    assert.deepEqual(w.db.prepare("SELECT total_changes() AS n").get(), before, "nothing written");
    assert.equal((await w.ask(linNew, "GET", "/vault/requests")).body.requests.length, 3, "all still wait for Lin");
  }
});

test("what is written goes by the name as it is in the write's own transaction", async (t) => {
  for (const [path, body] of [["/vault/plain", itemOf(OTHER)], ["/vault/plain/lasts", { lasts: "once", at: 5 }]] as const) {
    const w = world(t);
    await w.ask(linOld, "PUT", "/vault/plain", itemOf());
    const { libraryOf } = w.plain.accounts;
    // (Mei comes with the email right after the name was taken for Lin)
    w.plain.accounts.libraryOf = function (this: unknown, ws: string, sub: string, email: string) {
      const name = libraryOf.call(w.plain.accounts, ws, sub, email);
      if (sub === "acct-lin") { w.plain.accounts.libraryOf = libraryOf; libraryOf.call(w.plain.accounts, WS, "acct-mei", OLD); }
      return name;
    };
    const a = await w.ask(linOld, "PUT", path, body);
    assert.deepEqual([a.status, a.body.code], [409, "vault_conflict"], path);
    assert.match(a.body.error, /try again/);
    assert.deepEqual((await w.ask(mei, "GET", "/vault/plain")).body, { items: [], locked: false }, "nothing under the name Mei has now");
    assert.equal((await w.ask(linOld, "PUT", path, body)).status, 200, "and written once tried again");
  }
});

test("what waits and what was used is read again where the library's name went to another account meanwhile", async (t) => {
  const w = world(t);
  w.chat("s-lin", OLD, "acct-lin");
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  const names: string[] = [];
  const read = () => w.plain.accounts.read(WS, "acct-lin", () => w.plain.accounts.libraryOf(WS, "acct-lin", OLD), async (name) => {
    names.push(name);
    if (names.length === 1) await w.ask(mei, "GET", "/vault/plain");
    return name;
  });
  assert.equal(await read(), parkedName("acct-lin"));
  assert.deepEqual(names, [OLD, parkedName("acct-lin")]);
  let turns = 0;
  await assert.rejects(w.plain.accounts.read(WS, "acct-lin", () => w.plain.accounts.libraryOf(WS, "acct-lin", OLD), () => {
    w.db.prepare("UPDATE vault_plain_owners SET owner = ? WHERE sub = 'acct-lin'").run(`moved${++turns}@account.invalid`);
  }), /try again/);
  assert.equal(turns, 3, "not without end");
});

test("the uses read for an account while its library's name goes to another are its own alone", async (t) => {
  const w = world(t);
  const used = (id: string, item: string, owner: string) => w.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, ?, 's', 'granted', ?)")
    .run(WS, id, JSON.stringify({ ws: WS, id, session: "s", vault: PLAIN, owner, item, mode: "env", status: "granted", at: 10 }));
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  used("r-lin", ITEM, OLD);
  const asked = w.ask(linOld, "GET", "/vault/uses", {}, [["vault", PLAIN]]);
  // (the route is waiting for the first page of its index: Mei comes with the email, and has a use of their own)
  await w.ask(mei, "GET", "/vault/plain");
  used("r-mei", OTHER, OLD);
  const uses = (await asked).body.uses.map((u: { item: string }) => u.item);
  assert.deepEqual(uses, [ITEM]);
});

test("a sign-in taken back is kept only in an item of the library its request was for", async (t) => {
  for (const owner of [NEW, OLD]) {
    const w = world(t);
    w.plain.put({ ...itemOf(ITEM, 0, { kind: "browser", modes: ["browser"] }), kind: "browser", fields: { cookies: "[]" }, ws: WS, owner: OLD } as unknown as PlainItem);
    w.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'r1', 's', 'granted', ?)")
      .run(WS, JSON.stringify({ ws: WS, id: "r1", session: "s", vault: PLAIN, owner, item: ITEM, mode: "browser", status: "granted", at: 10 }));
    w.secrets.renewed("s", "r1", '[{"name":"n"}]', WS);
    assert.equal(w.plain.item(WS, ITEM)!.version, owner === OLD ? 1 : 0);
  }
});

test("the owners kept for chats that moved away go with the library, those of another workspace stay", async (t) => {
  const w = world(t);
  w.db.exec(`CREATE TABLE station_home_ws (id INTEGER PRIMARY KEY, home TEXT); INSERT INTO station_home_ws VALUES (1, '${WS}');
    CREATE TABLE handed_over (session TEXT PRIMARY KEY, ws TEXT, vault_owners TEXT);`);
  const kept = JSON.stringify(["kai@example.com", OLD]);
  for (const [session, ws, owners] of [["home", null, kept], ["named", WS, kept], ["other", "w2", kept], ["none", WS, null], ["broken", WS, "{"]]) w.db.prepare("INSERT INTO handed_over VALUES (?, ?, ?)").run(session!, ws!, owners!);
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  await w.ask(mei, "GET", "/vault/plain");
  const now = JSON.stringify(["kai@example.com", w.owner()]);
  assert.notEqual(w.owner(), OLD);
  assert.deepEqual(w.db.prepare("SELECT session, vault_owners AS o FROM handed_over ORDER BY session").all().map((r) => [r.session, r.o]),
    [["broken", "{"], ["home", now], ["named", now], ["none", null], ["other", kept]]);
});

test("a table of moved chats from before the owners were kept there is no reason not to give a library its new name", async (t) => {
  const w = world(t);
  w.db.exec(`CREATE TABLE station_home_ws (id INTEGER PRIMARY KEY, home TEXT); CREATE TABLE handed_over (session TEXT PRIMARY KEY, ws TEXT);`);
  await w.ask(linOld, "PUT", "/vault/plain", itemOf());
  assert.equal((await w.ask(mei, "GET", "/vault/plain")).status, 200);
  assert.notEqual(w.owner(), OLD);
});

test("an account that comes with no email is given nothing", async (t) => {
  const w = world(t);
  const a = await w.ask({ sub: "acct-kai", email: "" }, "GET", "/vault/plain");
  assert.equal(a.status, 403);
  assert.match(a.body.error, /sign in to the app again/);
  assert.deepEqual((await w.ask({ sub: "acct-kai", email: "" }, "GET", "/vault/requests")).body.requests, []);
});
