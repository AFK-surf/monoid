// An org's audit log (src/org-audit.ts): written to the Directory's outbox with each change and delivered to the org's
// own object, kept once however often it comes; read by its owners, admins and auditors a page at a time, filtered,
// and exported as JSON lines or CSV; break-glass written there as such.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { json, orgSetUp, orgWorkspace, refused, rows } from "./org-fixture.ts";

test("each change reaches the org's own log once, by the outbox, and leaves nothing waiting there", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    await orgWorkspace(olga, org, "Team");
    await h.settled();
    // Nothing of it kept by the Directory once delivered: the log is the org's object's.
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM outbox WHERE kind = 'org_audit'"), [{ n: 0 }]);
    const log = await h.object("ORG_AUDIT", org);
    const kept = (await log.list({ limit: 200 })).events as any[];
    assert.deepEqual(kept.map((e) => e.action).reverse(), ["org.create", "org.member.add", "org.member.add", "org.member.add", "org.workspace.create"]);
    const made = kept[0];
    assert.deepEqual([made.actor_sub, made.actor_email, made.target_kind, made.target_label], [sub.olga, "olga@example.test", "workspace", "Team"]);
    // The operator's own: their account's sub and email.
    assert.equal(kept.at(-1).actor_email, "alice@example.test");
    assert.equal(JSON.parse(kept.at(-1).detail).owner_email, "olga@example.test");

    // Delivered again (a delivery the outbox could not see arrive): kept once.
    assert.equal((await log.deliver(org, { audit: [made, made] })).live, true);
    assert.equal((await log.list({ limit: 200 })).events.length, kept.length);
  } finally {
    await h.close();
  }
});

test("the log is read a page at a time, filtered, and exported, by the org's readers alone", async () => {
  const h = await harness();
  try {
    const { org, olga, adam, aud, mia, gus, sub } = await orgSetUp(h);
    const ws = await orgWorkspace(adam, org, "Team", { owners: ["mia@example.test"] });
    assert.equal((await olga("POST", `/v1/orgs/${org}/workspaces/${ws}/join-self`, { reason: "incident, \"#42\"" })).status, 200);
    await h.settled();

    // Readers only.
    assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/audit`)), [403, "forbidden"]);
    assert.deepEqual(await refused(gus("GET", `/v1/orgs/${org}/audit`)), [404, "org_not_found"]);
    assert.deepEqual(await refused(gus("GET", `/v1/orgs/${org}/audit/export`)), [404, "org_not_found"]);

    // Pages of two, newest first, each after the last's cursor, together the whole log.
    const all = (await json(aud("GET", `/v1/orgs/${org}/audit?limit=200`))).events as any[];
    assert.equal(all.length, 6);
    const paged: any[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await json(aud("GET", `/v1/orgs/${org}/audit?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`));
      assert.ok(page.events.length <= 2);
      paged.push(...page.events);
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(paged.map((e) => e.id), all.map((e) => e.id));
    assert.deepEqual(await refused(aud("GET", `/v1/orgs/${org}/audit?cursor=nope`)), [400, "invalid_cursor"]);

    // Break-glass, as such: who, where, why.
    const glass = (await json(aud("GET", `/v1/orgs/${org}/audit?action=org.workspace.break_glass`))).events as any[];
    assert.equal(glass.length, 1);
    assert.deepEqual([glass[0].actor_sub, glass[0].target_kind, glass[0].target_id, glass[0].target_label], [sub.olga, "workspace", ws, "Team"]);
    assert.deepEqual(JSON.parse(glass[0].detail), { reason: "incident, \"#42\"", role: "admin", was: null });
    // By actor (sub or email), by target, by time.
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/audit?actor=ADAM@example.test`))).events.map((e: any) => e.action), ["org.workspace.create"]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/audit?actor=${sub.adam}`))).events.map((e: any) => e.action), ["org.workspace.create"]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/audit?target=${ws}`))).events.map((e: any) => e.action), ["org.workspace.break_glass", "org.workspace.create"]);
    const at = all[0].created_at as number;
    assert.equal((await json(aud("GET", `/v1/orgs/${org}/audit?from=${at + 1}`))).events.length, 0);
    assert.equal((await json(aud("GET", `/v1/orgs/${org}/audit?from=${at}&to=${at}`))).events.length, all.filter((e) => e.created_at === at).length);

    // Exported: JSON lines, one event a line as listed; CSV with its header and quoted cells.
    const lines = await aud("GET", `/v1/orgs/${org}/audit/export`);
    assert.equal(lines.status, 200);
    assert.match(lines.headers.get("content-type")!, /^application\/x-ndjson/);
    assert.equal(lines.headers.get("content-disposition"), `attachment; filename="${org}-audit.jsonl"`);
    assert.deepEqual((await lines.text()).trimEnd().split("\n").map((l) => JSON.parse(l)), all);
    const csv = await aud("GET", `/v1/orgs/${org}/audit/export?format=csv&action=org.workspace.break_glass`);
    assert.match(csv.headers.get("content-type")!, /^text\/csv/);
    const text = await csv.text();
    const [header, row, end] = text.split("\r\n");
    assert.equal(header, "id,created_at,actor_sub,actor_email,action,target_kind,target_id,target_label,detail");
    assert.equal(row, [glass[0].id, glass[0].created_at, sub.olga, "olga@example.test", "org.workspace.break_glass", "workspace", ws, "Team", `"${glass[0].detail.replaceAll('"', '""')}"`].join(","));
    assert.equal(end, "");
  } finally {
    await h.close();
  }
});

test("CSV protects text cells before quoting and leaves the JSON log intact", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    await h.settled();
    const log = await h.object("ORG_AUDIT", org);
    const event = (await log.list({ limit: 1 })).events[0];
    const labels = ["  =1,2", "+1", "-2", "@x", "\tvalue", "\rvalue"];
    await log.deliver(org, { audit: labels.map((target_label, i) => ({ ...event, id: `cell${i}`, target_label })) });
    const csv = await (await olga("GET", `/v1/orgs/${org}/audit/export?format=csv`)).text();
    const lines = await (await olga("GET", `/v1/orgs/${org}/audit/export`)).text();
    for (const label of labels) {
      assert.ok(csv.includes(/[,\r]/.test(label) ? `,"'${label}",` : `,'${label},`));
      assert.ok(lines.includes(JSON.stringify(label)));
    }
  } finally {
    await h.close();
  }
});

test("only the org or operator deletes a managed workspace, clearing unused tokens and auditing once", async () => {
  const h = await harness();
  try {
    const { org, olga, operator } = await orgSetUp(h);
    const ids = [];
    for (const admin of [true, false]) {
      const ws = await orgWorkspace(olga, org, admin ? "A" : "B");
      ids.push(ws);
      assert.equal((await olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "box", workspace: ws })).status, 200);
      assert.deepEqual(await refused(olga("DELETE", `/v1/workspaces/${ws}`)), [403, "org_managed_workspace"]);
      const answer = admin ? await operator("POST", `/v1/admin/workspaces/${ws}/delete`) : await olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}`);
      assert.equal(answer.status, 200);
      assert.deepEqual(await rows(h, "SELECT org FROM org_enrollments WHERE workspace = ?", ws), []);
    }
    await h.settled();
    const events = (await json(olga("GET", `/v1/orgs/${org}/audit?action=org.workspace.delete`))).events;
    assert.deepEqual(events.map((e: any) => e.target_id).sort(), ids.sort());
  } finally {
    await h.close();
  }
});
