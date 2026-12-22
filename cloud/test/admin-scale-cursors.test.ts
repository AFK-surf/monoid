// Split from admin-scale.test.ts: bad page arguments, cursor stability, ADMIN_EMAIL lookup, scoped keys, and console call batching.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { atobUrl, list, pagedView, pages, pagesValue, plain, RELEASING, releaseToken, seeded, SPEC, type J, type Page } from "./_admin-scale-helpers.ts";

test("a page asked wrong is refused, never a 500; a cursor whose row is gone goes on where it was; no page holds more than 200", async () => {
  const { h, get, admin } = await seeded();
  try {
    for (const bad of ["limit=0", "limit=201", "limit=abc", "limit=-1", "limit=1.5", "limit=50&cursor=nope", "limit=50&cursor=12.%21%21", `limit=50&cursor=${"9".repeat(10)}.QQ`, `limit=50&q=${"x".repeat(321)}`, `limit=50&cursor=1.${"A".repeat(900)}`, `limit=50&sort=${"s".repeat(65)}`]) {
      for (const name of ["users", "workspaces", "invite-codes"]) {
        const answer = await admin("GET", `/v1/admin/${name}?${bad}`);
        assert.equal(answer.status, 400, `${name}?${bad}`);
      }
    }
    // (an injected word is a word: nothing found, nothing run)
    const injected = (await get(`/v1/admin/users?limit=50&q=${encodeURIComponent("' OR 1=1 --")}&filter=${encodeURIComponent("all'; DROP TABLE users")}`)) as Page;
    assert.equal(injected.total, 0);
    assert.equal((await get("/v1/admin/users")).users.length, SPEC.users + 1);
    const most = (await get("/v1/admin/users?limit=200")) as Page;
    assert.equal((most.users as unknown[]).length + (most.pending as unknown[]).length, 200);
    // A cursor whose last row is no longer listed goes on from where it was.
    const first = (await get("/v1/admin/workspaces?limit=10&sort=created")) as Page;
    const second = (await get(`/v1/admin/workspaces?limit=10&sort=created&cursor=${first.next_cursor}`)) as Page;
    const gone = (first.workspaces as J[]).at(-1).id as string;
    assert.equal((await admin("POST", `/v1/admin/workspaces/${gone}/delete`)).status, 200);
    const after = (await get(`/v1/admin/workspaces?limit=10&sort=created&cursor=${first.next_cursor}`)) as Page;
    assert.deepEqual((after.workspaces as J[]).map((w) => w.id), (second.workspaces as J[]).map((w) => w.id));
    // Without `limit`, each list is whole as before (the scripts', an older console's).
    const whole = await get("/v1/admin/invite-codes");
    assert.deepEqual(Object.keys(whole), ["codes"]);
  } finally {
    await h.close();
  }
});

test("a cursor goes on after its last row's key: rows that moved, or both rows about it gone, neither repeat nor lose those that did not; an email of 64@190 characters lists and opens", async () => {
  const { h, admin, get } = await seeded({ ...SPEC, users: 90, workspaces: 10, codes: 10, pending: 0 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const ask = { limit: 20, cursor: null as string | null, q: "", filter: null, sort: null };
    const ids = (p: J) => [...p.users.map((u: J) => u.sub), ...p.pending.map((x: J) => `email:${x.email}`)];
    const first = plain(await directory.adminUsersPage(ask));
    const before = [...ids(first)];
    let cursor = first.next_cursor;
    const rest: string[] = [];
    const wholeBefore = plain(await directory.adminUsers()).map((u: J) => u.sub as string);
    // The first page's last moves first; one not read yet moves first; the two after the cursor go.
    const page2 = plain(await directory.adminUsersPage({ ...ask, cursor })).users.map((u: J) => u.sub as string);
    const moved = page2[10]!;
    const [gone1, gone2] = [page2[0]!, page2[1]!];
    await directory.sqlRun("UPDATE users SET last_seen = ? WHERE sub IN (?, ?)", h.now(), before.at(-1)!, moved);
    await directory.sqlRun("DELETE FROM users WHERE sub IN (?, ?)", gone1, gone2);
    for (;;) {
      const p = plain(await directory.adminUsersPage({ ...ask, cursor }));
      rest.push(...ids(p));
      if (!p.has_more) break;
      cursor = p.next_cursor;
    }
    const read = [...before, ...rest];
    assert.equal(new Set(read).size, read.length, "no row twice");
    const still = wholeBefore.filter((s: string) => ![gone1, gone2, moved, before.at(-1)].includes(s));
    for (const s of still) assert.ok(read.includes(s), `${s} read`);

    // An email given rights, as long as one is let be (64@190), in Chinese: listed, paged past, and opened.
    const email = `${"长".repeat(64)}@${"邮".repeat(186)}.com`;
    assert.equal((await admin("POST", "/v1/admin/pending", { email, beta: true })).status, 200);
    let found = false;
    let c: string | null = null;
    for (;;) {
      const p = (await get(`/v1/admin/users?limit=7&filter=pending${c ? `&cursor=${c}` : ""}`)) as J;
      if ((p.pending as J[]).some((x) => x.email === email)) found = true;
      if (!p.has_more) break;
      assert.ok(p.next_cursor.length < 200);
      c = p.next_cursor;
    }
    assert.ok(found);
    // Two of them by name, a page each: the cursor says the name, and holds it.
    const other = `${"短".repeat(64)}@${"邮".repeat(186)}.com`;
    assert.equal((await admin("POST", "/v1/admin/pending", { email: other })).status, 200);
    const byName: string[] = [];
    for (let c2: string | null = null; ;) {
      const p = (await get(`/v1/admin/users?limit=1&filter=pending&sort=name${c2 ? `&cursor=${c2}` : ""}`)) as J;
      byName.push(...(p.pending as J[]).map((x) => x.email as string));
      if (!p.has_more) break;
      assert.ok(p.next_cursor.length <= 2048, `${p.next_cursor.length}`);
      c2 = p.next_cursor;
    }
    assert.deepEqual(byName.sort(), [email, other].sort());
    // Emails of control characters (each six in JSON): by name, a page each.
    const [x1, x2] = [`${"\u0001".repeat(64)}@${"\u0001".repeat(190)}`, `${"\u0002".repeat(64)}@${"\u0002".repeat(190)}`];
    for (const e of [x1, x2]) assert.equal((await admin("POST", "/v1/admin/pending", { email: e })).status, 200);
    const control: string[] = [];
    let longest = 0;
    for (let c3: string | null = null; ;) {
      const p = (await get(`/v1/admin/users?limit=1&filter=pending&sort=name${c3 ? `&cursor=${c3}` : ""}`)) as J;
      control.push(...(p.pending as J[]).map((x) => x.email as string));
      if (!p.has_more) break;
      longest = Math.max(longest, p.next_cursor.length);
      c3 = p.next_cursor;
    }
    assert.ok(control.includes(x1) && control.includes(x2));
    assert.ok(longest > 2048 && longest <= 4096, `${longest}`);
    // A cursor's parts each of its kind for the sort, or refused.
    const cursorOf = (key: unknown[]) => Buffer.from(JSON.stringify(key)).toString("base64url");
    for (const [sort, key] of [["seen", ["oops", 0, 0, "x"]], ["seen", [0, 0, 0, 3]], ["seen", [0, 0, 1, "x"]], ["seen", [0, 0, 2, "x"]], ["created", [0, 0]], ["name", [1, 0, 0, "x"]]] as const) {
      assert.equal((await admin("GET", `/v1/admin/users?limit=5&sort=${sort}&cursor=${cursorOf([...key])}`)).status, 400, `${sort} ${JSON.stringify(key)}`);
    }
    assert.equal((await admin("GET", `/v1/admin/workspaces?limit=5&sort=created&cursor=${cursorOf([0, 1])}`)).status, 400);
    assert.equal((await admin("GET", `/v1/admin/invite-codes?limit=5&cursor=${cursorOf([0, "C1"])}`)).status, 400);
    const item = await get(`/v1/admin/users/${encodeURIComponent(`email:${email}`)}`);
    assert.equal(item.pending.email, email);
    assert.equal((await admin("GET", `/v1/admin/users/${encodeURIComponent(`email:${"x".repeat(300)}@x.io`)}`)).status, 400);
    // An account's whole email of 64@190 (255 characters) looked for: found, it alone.
    const whole = `${"a".repeat(64)}@${"b".repeat(186)}.com`;
    assert.equal(whole.length, 255);
    await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('longest', ?, 'Longest', '', ?, NULL)", whole, h.now() - 60);
    const found255 = (await get(`/v1/admin/users?limit=50&q=${encodeURIComponent(whole)}`)) as J;
    assert.deepEqual([found255.total, (found255.users as J[]).map((u) => u.sub)], [1, ["longest"]]);
  } finally {
    await h.close();
  }
});

// (lower case past ASCII, its length changed as JavaScript lowers it: İ, and one of two UTF-16 units: 𐐀)
for (const admin of ["Élodie@example.test", "İnci@example.test", "𐐀lodie@example.test"]) test(`an ADMIN_EMAIL with letters past ASCII (${admin}) is its account's in any case, as the whole list has it`, async () => {
  const h = await harness({ adminEmail: admin });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    assert.equal(await directory.seedScale({ ...SPEC, users: 20, workspaces: 6, codes: 2, pending: 0, feedback: 0 }), null);
    await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('elodie', ?, 'Élodie', '', ?, NULL)", admin.toLowerCase(), h.now() - 60);
    await directory.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('WSELODIE', 'Élodie', 'elodie', ?)", h.now() - 30);
    const whole = plain(await directory.adminUsers()) as J[];
    assert.equal(whole.find((u) => u.sub === "elodie").admission, "admin");
    const now = h.now();
    const users = { users: whole, pending: plain(await directory.adminPending()) };
    for (const filter of ["stuck", "creators"]) {
      const page = plain(await directory.adminUsersPage({ limit: 200, cursor: null, q: "", filter, sort: "created" }));
      assert.deepEqual(page.users.map((u: J) => u.sub), list("users", users, "", filter, "created", 1000, now).rows.map((r: J) => r.id), filter);
    }
    const ws = plain(await directory.adminWorkspacesPage({ limit: 200, cursor: null, q: "", filter: "full", sort: "created" }));
    assert.deepEqual(ws.workspaces.map((w: J) => w.id), list("workspaces", { workspaces: plain(await directory.adminWorkspaces()) }, "", "full", "created", 1000, now).rows.map((r: J) => r.id));
  } finally {
    await h.close();
  }
});

test("ADMIN_EMAIL's accounts are found by their email as JavaScript lowers it, in one read however many accounts there are", async () => {
  for (const [admin, email] of [["İnci@example.test", "İnci@example.test"], ["k@example.test", "\u212a@example.test"]]) {
    const h = await harness({ adminEmail: admin });
    try {
      const directory = await h.object("DIRECTORY", "primary");
      await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('boss', ?, 'Boss', '', ?, NULL)", email, h.now() - 60);
      const ask = { limit: 50, cursor: null, q: "", filter: "stuck", sort: "created" };
      const reads: number[] = [];
      for (const [seed, tag] of [[31, "x"], [32, "y"], [33, "z"]] as const) {
        assert.equal(await directory.seedScale({ ...SPEC, users: 300, workspaces: 5, codes: 0, pending: 0, feedback: 0, seed, tag }), null);
        // (the rows written without it lowered first, then each read alone)
        await directory.adminOverview();
        reads.push(plain(await directory.rowsOf("adminOverview")));
        const page = plain(await directory.adminUsersPage(ask));
        assert.ok(!page.users.some((u: J) => u.sub === "boss"), `${admin}: its account is the admin's, not stuck`);
        assert.equal(plain(await directory.adminUsers()).find((u: J) => u.sub === "boss").admission, "admin");
      }
      assert.ok(reads.every((n) => n === reads[0]), `${admin}: ${reads.join(", ")}`);
      // An email changed as code from before the lowered one changes it (only the email): found by the new one again.
      await directory.sqlRun("UPDATE users SET email = 'other@example.test' WHERE sub = 'boss'");
      await directory.sqlRun("UPDATE users SET email = ?, admitted = NULL WHERE sub = 'scalex-u000001'", email);
      await directory.sqlRun("DELETE FROM members WHERE sub = 'scalex-u000001'");
      const whole = plain(await directory.adminUsers()) as J[];
      assert.equal(whole.find((u) => u.sub === "scalex-u000001").admission, "admin");
      // (its stuck count is the whole list's: the new account the admin's, the one that was stuck as it was)
      assert.equal(plain(await directory.adminOverview()).users.stuck, whole.filter((u) => u.admission === null).length, admin);
      const stuck = plain(await directory.adminUsersPage({ ...ask, limit: 200 }));
      assert.ok(!stuck.users.some((u: J) => u.sub === "scalex-u000001") && stuck.users.some((u: J) => u.sub === "boss"), admin);
    } finally {
      await h.close();
    }
  }
});

test("a key reads the new pages with `read` alone, is refused them without it, and sees codes redacted in pages and items as in the list", async () => {
  const { h, get, admin } = await seeded({ ...SPEC, users: 40, workspaces: 20, codes: 30 });
  try {
    const keyOf = async (scopes: string[]) => ((await (await admin("POST", "/v1/admin/keys/scoped", { name: `k ${scopes.join(" ")}`, scopes })).json()) as { key: string }).key;
    const call = (key: string) => (path: string) => h.fetch(path, { headers: { authorization: `Bearer ${key}`, "cf-connecting-ip": "203.0.113.10" } });
    const reader = call(await keyOf(["read"]));
    const infra = call(await keyOf(["infra"]));
    const users = await get("/v1/admin/users");
    const ws = await get("/v1/admin/workspaces");
    const someone = (users.users as J[]).find((u) => u.workspaces.length > 0).sub as string;
    const routes = ["/v1/admin/overview", "/v1/admin/users?limit=10", "/v1/admin/workspaces?limit=10", "/v1/admin/invite-codes?limit=10", `/v1/admin/users/${someone}`, `/v1/admin/workspaces/${(ws.workspaces as J[])[0].id}`];
    for (const path of routes) {
      assert.equal((await reader(path)).status, 200, path);
      const refused = await infra(path);
      assert.equal(refused.status, 403, path);
      assert.equal(((await refused.json()) as J).error, "insufficient_scope", path);
    }
    // Redacted as the whole list is to the same key, and searched as it shows them.
    const listed = (await (await reader("/v1/admin/invite-codes")).json()) as J;
    const paged = (await (await reader("/v1/admin/invite-codes?limit=200")).json()) as J;
    assert.deepEqual(paged.codes, listed.codes);
    assert.ok((paged.codes as J[]).every((c) => /\*\*\*\*-\*\*\*\*$/.test(c.code) && c.url === undefined));
    const real = (await get("/v1/admin/invite-codes")).codes[0].code as string;
    assert.equal(((await (await reader(`/v1/admin/invite-codes?limit=10&q=${encodeURIComponent(real)}`)).json()) as J).total, 0);
    const cursored = (await (await reader("/v1/admin/invite-codes?limit=5")).json()) as J;
    assert.ok(cursored.next_cursor);
    for (const c of (await get("/v1/admin/invite-codes")).codes as J[]) assert.ok(!atobUrl(cursored.next_cursor).includes(c.code));
    const usedBy = (listed.codes as J[]).find((c) => c.used_by)?.used_by?.sub as string | undefined;
    if (usedBy) {
      const item = (await (await reader(`/v1/admin/users/${usedBy}`)).json()) as J;
      assert.ok((item.codes as J[]).every((c) => /\*\*\*\*-\*\*\*\*$/.test(c.code)));
    }
  } finally {
    await h.close();
  }
});

test("the console's calls note its operator once and mark the reports in the one call that lists them; a release forgets what was held", async () => {
  const h = await harness({ changelogCacheSeconds: 30, statusRepoId: "42", push: () => ({ status: 200, body: JSON.stringify({ keys: [RELEASING.jwk] }) }) });
  try {
    const tokens = await h.login("alice");
    const admin = h.as(tokens, "admin");
    const directory = await h.object("DIRECTORY", "primary");
    plain(await directory.consoleCalls());
    await h.fetch("/__test/fixes-asked");
    for (let i = 0; i < 5; i++) assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    // One operator note for all five, the fixes asked of ServiceStatus once, and no Directory call but the list itself.
    assert.deepEqual(plain(await directory.consoleCalls()), { noteOperator: 1, markFixed: 0, adminFeedback: 5, adminOverview: 0 });
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 1);
    assert.equal((await admin("GET", "/v1/admin/overview")).status, 200);
    assert.deepEqual(plain(await directory.consoleCalls()), { noteOperator: 0, markFixed: 0, adminFeedback: 0, adminOverview: 1 });
    // Past what this isolate holds (FIXES_HELD_S, OPERATOR_NOTE_MS): asked again, once.
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 31 }) });
    assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 1);
    assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 0);
    // A release out forgets what this isolate held: the next list asks again.
    const told = await h.fetch("/v1/releases/out", { method: "POST", headers: { authorization: `Bearer ${await releaseToken(h)}` } });
    assert.equal(told.status, 200);
    await h.fetch("/__test/fixes-asked");
    assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 1);
    assert.equal(plain(await directory.consoleCalls()).noteOperator, 0);
  } finally {
    await h.close();
  }
});
