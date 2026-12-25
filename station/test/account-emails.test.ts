// The emails each account came with here (store/account-emails.ts), as a member's request, their connection and what the
// mesh saw before tell them. The Pion station's twin: host_sessions `account_emails_test.pion`.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admin } from "../src/api/admin.ts";
import { SeenDevices } from "../src/mesh/seen-devices.ts";
import { AccountEmails } from "../src/store/account-emails.ts";
import { Store } from "../src/store/store.ts";

const HOUR = 3_600_000;
const lin = { workspace: "w1", sub: "acct-lin", email: "Lin@Example.com ", name: "Lin", role: "member", device: "d1", home: true };

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "account-emails-"));
  const store = Store.open(join(dir, "stillfail.db"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const rows = () => store.db.prepare("SELECT ws,sub,email,first_at,last_at FROM account_emails ORDER BY ws,sub,email").all().map((r) => Object.values(r).join(" "));
  return { dir, store, rows };
}

test("a member's request keeps the email their account came with, and a changed email beside the one before", async (t) => {
  const { store, rows } = world(t);
  t.mock.timers.enable({ apis: ["Date"], now: 10 * HOUR });
  const admin = new Admin({ names: new Map(), read: async () => "{}" } as never, { store });
  const ask = (viewer: object) => admin.handle({ method: "GET", path: "/inbox-state", query: [], search: "", headers: {}, body: Buffer.alloc(0), viewer, lang: "en" } as never);
  await ask(lin);
  assert.deepEqual(rows(), [`w1 acct-lin lin@example.com ${10 * HOUR} ${10 * HOUR}`]);
  t.mock.timers.setTime(11 * HOUR - 1);
  await ask(lin);
  assert.deepEqual(rows(), [`w1 acct-lin lin@example.com ${10 * HOUR} ${10 * HOUR}`], "not written at every request");
  t.mock.timers.setTime(11 * HOUR);
  await ask(lin);
  await ask({ ...lin, email: "lin.new@example.com" });
  // (the email goes to another account, and each is kept with its own)
  await ask({ ...lin, sub: "acct-mei" });
  await ask({ ...lin, workspace: "w2" });
  assert.deepEqual(rows(), [
    `w1 acct-lin lin.new@example.com ${11 * HOUR} ${11 * HOUR}`,
    `w1 acct-lin lin@example.com ${10 * HOUR} ${11 * HOUR}`,
    `w1 acct-mei lin@example.com ${11 * HOUR} ${11 * HOUR}`,
    `w2 acct-lin lin@example.com ${11 * HOUR} ${11 * HOUR}`,
  ]);
  // (the vault's own record is untouched: an email new to it is what takes a library along)
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='vault_plain_emails'").get() === undefined
    || store.db.prepare("SELECT 1 FROM vault_plain_emails").get() === undefined, true);
});

test("one who names no account is not kept", (t) => {
  const { store, rows } = world(t);
  const emails = new AccountEmails(store.db);
  for (const who of [{ sub: "" }, { email: " " }, { workspace: "" }, { sub: "lin@example.com" }, { workspace: "00000000000000000000000000" }]) emails.came({ ...lin, ...who }, 1);
  assert.deepEqual(rows(), []);
});

test("what the mesh saw before is taken once it can be read, its times kept", (t) => {
  const { dir, store, rows } = world(t);
  const file = join(dir, "seen-devices.json");
  writeFileSync(file, JSON.stringify([
    { workspace: "w1", sub: "acct-lin", email: "lin.new@example.com", device: "d1", base: null, kind: null, label: null, first_seen: 5, last_seen: 20, emails_before: ["Lin@example.com"] },
    { workspace: "w1", sub: "acct-lin", email: "lin.new@example.com", device: "d2", base: null, kind: null, label: null, first_seen: 5, last_seen: 9 },
  ]));
  const seen = new SeenDevices(file);
  let readable = false;
  const emails = new AccountEmails(store.db, () => (readable ? seen.accounts() : null));
  emails.takeSeen();
  assert.deepEqual(rows(), []);
  readable = true;
  emails.came({ ...lin, email: "lin.new@example.com" }, 30_000);
  const kept = ["w1 acct-lin lin.new@example.com 9000 30000", "w1 acct-lin lin@example.com 0 0"];
  assert.deepEqual(rows(), kept);
  new AccountEmails(store.db, () => seen.accounts()).takeSeen();
  assert.deepEqual(rows(), kept, "taken again by the next process, nothing goes back");
});

test("an email kept with its time keeps it as the mesh names it with none", (t) => {
  const { dir, store, rows } = world(t);
  new AccountEmails(store.db).came(lin, 36_000_000);
  const file = join(dir, "seen-devices.json");
  writeFileSync(file, JSON.stringify([
    { workspace: "w1", sub: "acct-lin", email: "lin.new@example.com", device: "d1", base: null, kind: null, label: null, first_seen: 5, last_seen: 40_000, emails_before: ["lin@example.com"] },
  ]));
  const seen = new SeenDevices(file);
  new AccountEmails(store.db, () => seen.accounts()).takeSeen();
  assert.deepEqual(rows(), ["w1 acct-lin lin.new@example.com 40000000 40000000", "w1 acct-lin lin@example.com 36000000 36000000"]);
  // A device is seen by a credential from before a change too: it is no later use of an email kept already.
  writeFileSync(file, JSON.stringify([{ workspace: "w1", sub: "acct-lin", email: "lin@example.com", device: "d1", base: null, kind: null, label: null, first_seen: 5, last_seen: 90_000, emails_before: [] }]));
  const later = new SeenDevices(file);
  new AccountEmails(store.db, () => later.accounts()).takeSeen();
  assert.deepEqual(rows(), ["w1 acct-lin lin.new@example.com 40000000 40000000", "w1 acct-lin lin@example.com 36000000 36000000"]);
});

test("a store that cannot be written refuses no request, and is tried again", (t) => {
  const { store, rows } = world(t);
  const emails = new AccountEmails(store.db);
  store.db.exec("PRAGMA query_only=ON");
  emails.came(lin, 1000);
  store.db.exec("PRAGMA query_only=OFF");
  emails.came(lin, 2000);
  assert.deepEqual(rows(), [], "not at once");
  emails.came(lin, 61_000);
  assert.deepEqual(rows(), ["w1 acct-lin lin@example.com 61000 61000"]);
});

test("retry backoff is not bypassed by a newer credential iat", (t) => {
  const { store, rows } = world(t);
  const credIat = () => store.db.prepare("SELECT cred_iat FROM account_emails ORDER BY ws,sub,email").all().map((r) => (r as { cred_iat: number }).cred_iat);
  const emails = new AccountEmails(store.db);
  store.db.exec("PRAGMA query_only=ON");
  emails.came(lin, 1000, 100);
  store.db.exec("PRAGMA query_only=OFF");
  emails.came(lin, 2000, 200);
  assert.deepEqual(rows(), [], "newer iat must not bypass 60s retry backoff");
  emails.came(lin, 61_000, 300);
  assert.deepEqual(rows(), ["w1 acct-lin lin@example.com 61000 61000"]);
  assert.deepEqual(credIat(), [300]);
});

test("a newer credential iat still refreshes cred_iat within the success debounce window", (t) => {
  const { store } = world(t);
  const credIat = () => store.db.prepare("SELECT cred_iat FROM account_emails ORDER BY ws,sub,email").all().map((r) => (r as { cred_iat: number }).cred_iat);
  const emails = new AccountEmails(store.db);
  emails.came(lin, 10 * HOUR, 100);
  assert.deepEqual(credIat(), [100]);
  emails.came(lin, 10 * HOUR + 1000, 200);
  assert.deepEqual(credIat(), [200], "newer iat must refresh cred_iat within AGAIN_MS");
});

test("takeSeen with no account rows marks taken without opening a write transaction", (t) => {
  const { store } = world(t);
  store.db.exec("PRAGMA query_only=ON");
  let reads = 0;
  const emails = new AccountEmails(store.db, () => {
    reads += 1;
    return { rows: [{ ws: "w1", sub: "lin@example.com", email: "lin@example.com", at: 20 }] };
  });
  emails.takeSeen();
  emails.takeSeen();
  assert.equal(reads, 1, "filtered-empty seen-devices must mark taken without writing under query_only");
  let emptyReads = 0;
  const emptyEmails = new AccountEmails(store.db, () => {
    emptyReads += 1;
    return { rows: [] };
  });
  emptyEmails.takeSeen();
  emptyEmails.takeSeen();
  assert.equal(emptyReads, 1, "empty seen-devices must mark taken without writing under query_only");
});
