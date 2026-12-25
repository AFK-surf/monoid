// A person's own marks as their email changes or goes to another account (store/account-marks.ts). The Pion station's twin
// runs the same cases: host_sessions `account_marks_test.pion`.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Admin } from "../src/api/admin.ts";
import { noteIssued } from "../src/mesh/credential.ts";
import { AccountEmails } from "../src/store/account-emails.ts";
import { accountAt, nameNow, viewerNow } from "../src/store/account-marks.ts";
import { Store } from "../src/store/store.ts";

type Step = { sql?: string[]; ws: string; sub: string; email: string; at: number; iat: number; told: string[]; marks?: string[]; emails?: string[]; times?: string[] };
const { cases } = JSON.parse(readFileSync(new URL("./fixtures/account-marks.json", import.meta.url), "utf8")) as { cases: { name: string; setup: string[]; steps: Step[] }[] };

const MARKS = [
  ...["reads", "dismissed", "thread_mentions"].map((t) => `SELECT '${t} '||viewer||' '||thread||' '||n||' '||at AS x FROM ${t}`),
  ...["hidden_chats", "shown_chats", "muted_chats", "kept_chats"].map((t) => `SELECT '${t} '||viewer||' '||thread AS x FROM ${t}`),
  "SELECT 'pins '||viewer||' '||session||' '||at||' '||COALESCE(folder,'NULL') AS x FROM pins",
  "SELECT 'identities '||viewer||' '||slack_user||' '||at AS x FROM identities",
].join(" UNION ALL ");

function open(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "account-marks-"));
  const store = Store.open(join(dir, "stillfail.db"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const said = (sql: string) => (store.db.prepare(sql).all() as { x: string }[]).map((r) => r.x).sort();
  return { dir, store, said };
}

for (const c of cases) {
  test(c.name, (t) => {
    const { store, said } = open(t);
    for (const sql of c.setup) store.db.exec(sql);
    const emails = new AccountEmails(store.db, undefined, () => "home");
    c.steps.forEach((s, i) => {
      for (const sql of s.sql ?? []) store.db.exec(sql);
      const told = [...emails.came({ workspace: s.ws, sub: s.sub, email: s.email }, s.at, s.iat)].sort();
      if (s.marks !== undefined) assert.deepEqual(said(MARKS), [...s.marks].sort(), `marks after step ${i + 1}`);
      if (s.emails !== undefined) assert.deepEqual(said("SELECT ws||' '||sub||' '||email AS x FROM account_emails"), [...s.emails].sort(), `emails after step ${i + 1}`);
      if (s.times !== undefined) assert.deepEqual(said("SELECT sub||' '||email||' '||first_at||' '||last_at AS x FROM account_emails"), [...s.times].sort(), `times after step ${i + 1}`);
      assert.deepEqual(told, [...s.told].sort(), `told at step ${i + 1}`);
    });
  });
}

test("the row of a time is the account's that had the email then, and nobody's where that cannot be told", () => {
  const HOUR = 3_600_000;
  const a = { sub: "a", first: 10 * HOUR, last: 20 * HOUR, has: false };
  const b = { sub: "b", first: 30 * HOUR, last: 40 * HOUR, has: true };
  for (const [uses, at, who] of [
    [[a], 0, "a"], [[a], 99 * HOUR, "a"], [[], 5, null],
    [[a, b], 1, "a"], [[a, b], 21 * HOUR, "a"], [[a, b], 21 * HOUR + 1, null], [[a, b], 30 * HOUR - 1, null], [[a, b], 30 * HOUR, "b"], [[a, b], 99 * HOUR, "b"], [[a, b], 0, null],
    [[a, { ...b, first: 15 * HOUR }], 16 * HOUR, null], [[a, { ...b, first: 0 }], 16 * HOUR, null],
    // (seen last by a credential from before: the one who has it now has it still)
    [[{ ...a, last: 50 * HOUR }, b], 99 * HOUR, "b"],
  ] as const) assert.equal(accountAt([...uses], at), who, `${JSON.stringify(uses)} at ${at}`);
});

test("who began a chat is said by the account, its email as it is now", (t) => {
  const { store } = open(t);
  const HOUR = 3_600_000;
  const emails = new AccountEmails(store.db);
  assert.equal(nameNow(store.db, "Lin@example.test", 5, null), "Lin@example.test", "nothing known of it");
  emails.came({ workspace: "w1", sub: "acct-lin", email: "Lin@example.test" }, HOUR);
  assert.equal(nameNow(store.db, "Lin@example.test", 5, null), "Lin@example.test");
  emails.came({ workspace: "w1", sub: "acct-lin", email: "lin.new@example.test" }, 2 * HOUR);
  assert.equal(nameNow(store.db, "lin@example.test", 0, null), "lin.new@example.test");
  emails.came({ workspace: "w2", sub: "acct-mei", email: "lin@example.test" }, 9 * HOUR);
  assert.equal(nameNow(store.db, "lin@example.test", HOUR, null), "lin.new@example.test");
  assert.equal(nameNow(store.db, "lin@example.test", 9 * HOUR, null), "lin@example.test");
  assert.equal(nameNow(store.db, "lin@example.test", 5 * HOUR, null), null, "between the two");
  assert.equal(nameNow(store.db, "lin@example.test", 5 * HOUR, "acct-lin"), "lin.new@example.test", "kept with its account");
  assert.equal(nameNow(store.db, "slack:T1:U1", 5, null), "slack:T1:U1");
});

test("an email another account took is not its person's before any more, nor theirs what was begun with it", (t) => {
  const { store } = open(t);
  const HOUR = 3_600_000;
  const emails = new AccountEmails(store.db);
  const name = (at: number, sub: string | null) => nameNow(store.db, "lin@example.test", at, sub);
  emails.came({ workspace: "w1", sub: "acct-lin", email: "lin@example.test" }, HOUR, 3600);
  assert.equal(viewerNow(store.db, "lin@example.test", "acct-mei"), "", "one not kept yet has no part in it");
  assert.equal(viewerNow(store.db, "kai@example.test", "acct-kai"), "kai@example.test");
  assert.equal(viewerNow(store.db, "Lin@example.test", "acct-lin"), "Lin@example.test");
  assert.equal(viewerNow(store.db, "local", "local"), "local");
  emails.came({ workspace: "w1", sub: "acct-mei", email: "lin@example.test" }, 9 * HOUR, 9 * 3600);
  assert.deepEqual([name(HOUR, null), name(9 * HOUR, "acct-lin"), name(9 * HOUR, null), name(HOUR, "acct-kai")], [null, null, "lin@example.test", null]);
  assert.equal(viewerNow(store.db, "lin@example.test", "acct-lin"), "", "with a credential from before");
  assert.equal(viewerNow(store.db, "lin@example.test", "acct-mei"), "lin@example.test");
  // Their old device comes late: what the next one writes stays theirs.
  emails.came({ workspace: "w1", sub: "acct-lin", email: "lin@example.test" }, 30 * HOUR, 3600);
  assert.equal(name(31 * HOUR, null), "lin@example.test");
  emails.came({ workspace: "w1", sub: "acct-lin", email: "lin.new@example.test" }, 32 * HOUR, 32 * 3600);
  assert.deepEqual([name(HOUR, null), viewerNow(store.db, "lin@example.test", "acct-lin")], ["lin.new@example.test", "lin.new@example.test"]);
});

test("the names an email is kept by are looked for once a table, however many rows two accounts share", (t) => {
  const { store } = open(t);
  const HOUR = 3_600_000;
  for (const [sub, first] of [["acct-lin", 1], ["acct-mei", 10]] as const) store.db.exec(`INSERT INTO account_emails(ws,sub,email,first_at,last_at) VALUES('w1','${sub}','lin@example.test',${first * HOUR},${(first + 1) * HOUR})`);
  for (let i = 0; i < 40; i++) store.db.exec(`INSERT INTO reads(viewer,thread,n,at) VALUES('lin@example.test',${i},1,${HOUR + i})`);
  let looks = 0;
  const db = new Proxy(store.db, {
    get: (of, key) => {
      const v = Reflect.get(of, key, of);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (key === "prepare" && String(args[0]).startsWith("WITH RECURSIVE")) looks++;
        return v.apply(of, args);
      };
    },
  });
  new AccountEmails(db).came({ workspace: "w1", sub: "acct-mei", email: "lin@example.test" }, 12 * HOUR);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM reads WHERE viewer='account:acct-lin'").get()!.n, 40);
  assert.ok(looks > 0 && looks <= 27, `${looks} looks for the names`);
});

test("each whose marks changed is told once it is written, by the newest credential of the account", async (t) => {
  const { store, said } = open(t);
  const told: string[] = [];
  const events = { rowsChanged: (viewer: string | null) => void told.push(`${viewer} ${said("SELECT viewer AS x FROM reads").join(",")}`) };
  const readers = { names: new Map(), read: async () => "{}", accountsAt: 0 };
  const admin = new Admin(readers as never, { store, events } as never);
  const viewer = { workspace: "w1", sub: "acct-lin", email: "lin@example.test", name: "Lin", role: "member", device: "d1", home: true };
  const ask = (v: object) => admin.handle({ method: "GET", path: "/inbox-state", query: [], search: "", headers: {}, body: Buffer.alloc(0), viewer: v, lang: "en" } as never);
  store.db.exec("INSERT INTO reads(viewer,thread,n,at) VALUES('lin@example.test',1,2,3)");
  noteIssued(viewer, 100);
  await ask(viewer);
  assert.deepEqual(told, []);
  const now = { ...viewer, email: "lin.new@example.test" };
  noteIssued(now, 200);
  await ask(now);
  // (and everyone, as who began and wrote what changed: their lists are read again whole)
  assert.deepEqual(told, ["lin.new@example.test lin.new@example.test,lin@example.test", "null lin.new@example.test,lin@example.test"]);
  assert.ok(readers.accountsAt > 0, "a reader that keeps who has which email looks again");
  assert.deepEqual(said("SELECT email||' '||cred_iat AS x FROM account_emails"), ["lin.new@example.test 200", "lin@example.test 100"]);
  // One with no marks at all: everyone is told still, but not of an account that only came for the first time.
  const kai = { ...viewer, sub: "acct-kai", email: "kai@example.test" };
  told.length = 0;
  await ask(kai);
  assert.deepEqual(told, []);
  await ask({ ...kai, email: "kai.new@example.test" });
  assert.deepEqual((told as string[]).map((x) => x.split(" ")[0]), ["null"]);
});

test("a store from before has the new columns, its pairs not dealt with yet", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "account-marks-old-"));
  const file = join(dir, "stillfail.db");
  Store.open(file).close();
  const old = new DatabaseSync(file);
  old.exec("DROP TABLE account_emails; CREATE TABLE account_emails (ws TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (ws, sub, email)) WITHOUT ROWID; INSERT INTO account_emails VALUES('w1','acct-lin','lin@example.test',1,2)");
  old.close();
  const store = Store.open(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual({ ...store.db.prepare("SELECT * FROM account_emails").get() }, { ws: "w1", sub: "acct-lin", email: "lin@example.test", first_at: 1, last_at: 2, cred_iat: 0, settled: 0, shown: "" });
});

test("marks are found by who made them, never by reading every row", (t) => {
  const { store } = open(t);
  for (const table of ["reads", "pins", "hidden_chats", "shown_chats", "muted_chats", "kept_chats", "dismissed", "thread_mentions", "identities"]) {
    for (const sql of [`SELECT viewer FROM ${table} WHERE viewer>'a' ORDER BY viewer LIMIT 1`, `SELECT * FROM ${table} m WHERE m.viewer='a'`, `DELETE FROM ${table} WHERE viewer='a'`]) {
      const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join("; ");
      assert.match(plan, /SEARCH .*viewer/, `${sql}: ${plan}`);
    }
  }
});

test("every table with a row a viewer moves with their email, or is here with why not", (t) => {
  const { store } = open(t);
  // (closed_cards and card_choices say who pressed what; kept_sends and kept_writes answer what a device sends again, by
  // a key only it knows)
  const stay = ["card_choices", "closed_cards", "kept_sends", "kept_writes"];
  const source = readFileSync(new URL("../src/store/account-marks.ts", import.meta.url), "utf8");
  const move = [...source.matchAll(/^  \{ name: "(\w+)"/gm)].map((m) => m[1]!);
  const tables = store.db.prepare("SELECT m.name AS x FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type='table' AND c.name='viewer'").all().map((r) => r.x as string);
  assert.deepEqual(tables.sort(), [...move, ...stay].sort());
});
