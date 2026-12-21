// An org's audit log (src/org-audit.ts): written to the Directory's outbox with each change and delivered to the org's
// own object, kept once however often it comes; read by its owners, admins and auditors a page at a time, filtered,
// and exported as JSON lines or CSV; an owner's intervention written there as such.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { json, later, orgSetUp, orgWorkspace, parseCsvRows, refused, rows, team } from "./org-fixture.ts";

test("grant and removal labels name the role and team while details retain their IDs", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const root = `/v1/orgs/${org}`;
    const ops = await team(olga, org, "Fleet, Ops");
    const custom = await json(olga("POST", root + "/roles", { name: "Fleet manager", permissions: ["infra.manage"], scope_kinds: ["team"] }));
    for (const [role_id, scope_type, scope_id, label] of [
      ["infra_admin", "org", org, "Infrastructure admin"],
      [custom.id, "team", ops, "Fleet manager (Fleet, Ops)"],
    ] as const) {
      const input = { principal_type: "user", principal_id: sub.mia, role_id, scope_type, scope_id };
      const { id } = await json(olga("POST", root + "/bindings", input));
      await json(olga("DELETE", root + "/bindings/" + id));
      await h.settled();
      const { events } = await json(olga("GET", root + "/audit?target=" + id));
      assert.deepEqual(events.map((e: { action: string }) => e.action).sort(), ["org.grant.add", "org.grant.remove"]);
      for (const event of events) {
        assert.equal(event.target_label, label);
        assert.deepEqual(JSON.parse(event.detail), { binding: id, ...input, ...(event.action === "org.grant.add" ? { expires_at: null } : {}) });
      }
      const csv = await olga("GET", root + "/audit/export?format=csv&target=" + id);
      assert.equal(csv.status, 200);
      const [header, ...records] = parseCsvRows(await csv.text());
      assert.deepEqual(header!.slice(6), ["target_id", "target_label", "detail"]);
      assert.equal(records.length, events.length);
      for (const [i, record] of records.entries()) {
        assert.deepEqual(record.slice(6), [id, label, events[i].detail]);
      }
    }
  } finally {
    await h.close();
  }
});

test("expired grants keep the same role and team labels and the original binding details", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const root = `/v1/orgs/${org}`;
    const ops = await team(olga, org, "Operations");
    const custom = await json(olga("POST", root + "/roles", { name: "Fleet manager", permissions: ["infra.manage"], scope_kinds: ["team"] }));
    const expires_at = (await later(h, 0)) + 60;
    const grants = [
      { role_id: "infra_admin", scope_type: "org", scope_id: org, label: "Infrastructure admin" },
      { role_id: custom.id, scope_type: "team", scope_id: ops, label: "Fleet manager (Operations)" },
    ];
    const expected = [];
    for (const { label, ...scope } of grants) {
      const input = { ...scope, principal_type: "user", principal_id: sub.mia, expires_at };
      const { id } = await json(olga("POST", root + "/bindings", input));
      expected.push({ label, detail: { binding: id, ...input } });
    }
    const now = await later(h, 61);
    await (await h.object("DIRECTORY", "primary")).sweepAt(now * 1000);
    await h.settled();
    for (const { label, detail } of expected) {
      const { events } = await json(olga("GET", root + "/audit?target=" + detail.binding));
      assert.deepEqual(events.map((e: { action: string }) => e.action).sort(), ["binding.expired", "org.grant.add"]);
      for (const event of events) {
        assert.equal(event.target_label, label);
        assert.deepEqual(JSON.parse(event.detail), detail);
      }
    }
  } finally {
    await h.close();
  }
});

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
    // (the operator's making of the org is the platform's record alone: none of its people did it)
    assert.deepEqual(kept.map((e) => e.action).reverse(), ["org.member.add", "org.grant.add", "org.grant.add", "org.workspace.create"]);
    const made = kept[0];
    assert.deepEqual([made.actor_sub, made.actor_email, made.target_kind, made.target_label], [sub.olga, "olga@example.test", "workspace", "Team"]);
    assert.ok(kept.every((e) => e.actor_email !== "alice@example.test"));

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
    const ws = await orgWorkspace(adam, org, "Team");
    const ends = h.now() + 3600;
    assert.equal((await olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin", expires_at: ends, reason: "incident, \"#42\"" })).status, 200);
    await h.settled();

    // Readers only.
    assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/audit`)), [403, "forbidden"]);
    assert.deepEqual(await refused(gus("GET", `/v1/orgs/${org}/audit`)), [404, "org_not_found"]);
    assert.deepEqual(await refused(gus("GET", `/v1/orgs/${org}/audit/export`)), [404, "org_not_found"]);

    // Pages of two, newest first, each after the last's cursor, together the whole log.
    const all = (await json(aud("GET", `/v1/orgs/${org}/audit?limit=200`))).events as any[];
    assert.equal(all.length, 5);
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

    // An intervention, as such: who, where, why, until when.
    const glass = (await json(aud("GET", `/v1/orgs/${org}/audit?action=access.intervene`))).events as any[];
    assert.equal(glass.length, 1);
    assert.deepEqual([glass[0].actor_sub, glass[0].target_kind, glass[0].target_id, glass[0].target_label], [sub.olga, "workspace", ws, "Team"]);
    const said = JSON.parse(glass[0].detail);
    assert.deepEqual([said.reason, said.role, said.principal_id, said.expires_at], ["incident, \"#42\"", "admin", sub.olga, ends]);
    // By actor (sub or email), by target, by time.
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/audit?actor=ADAM@example.test`))).events.map((e: any) => e.action), ["org.workspace.create"]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/audit?actor=${sub.adam}`))).events.map((e: any) => e.action), ["org.workspace.create"]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/audit?target=${ws}`))).events.map((e: any) => e.action), ["access.intervene", "org.workspace.create"]);
    const at = all[0].created_at as number;
    assert.equal((await json(aud("GET", `/v1/orgs/${org}/audit?from=${at + 1}`))).events.length, 0);
    assert.equal((await json(aud("GET", `/v1/orgs/${org}/audit?from=${at}&to=${at}`))).events.length, all.filter((e) => e.created_at === at).length);

    // Exported: JSON lines, one event a line as listed; CSV with its header and quoted cells.
    const lines = await aud("GET", `/v1/orgs/${org}/audit/export`);
    assert.equal(lines.status, 200);
    assert.match(lines.headers.get("content-type")!, /^application\/x-ndjson/);
    assert.equal(lines.headers.get("content-disposition"), `attachment; filename="${org}-audit.jsonl"`);
    assert.deepEqual((await lines.text()).trimEnd().split("\n").map((l) => JSON.parse(l)), all);
    const csv = await aud("GET", `/v1/orgs/${org}/audit/export?format=csv&action=access.intervene`);
    assert.match(csv.headers.get("content-type")!, /^text\/csv/);
    const text = await csv.text();
    const [header, row, end] = text.split("\r\n");
    assert.equal(header, "id,created_at,actor_sub,actor_email,action,target_kind,target_id,target_label,detail");
    assert.equal(row, [glass[0].id, glass[0].created_at, sub.olga, "olga@example.test", "access.intervene", "workspace", ws, "Team", `"${glass[0].detail.replaceAll('"', '""')}"`].join(","));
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
    const { org, olga, operator, mia, sub } = await orgSetUp(h);
    const ids = [];
    for (const admin of [true, false]) {
      const ws = await orgWorkspace(olga, org, admin ? "A" : "B");
      ids.push(ws);
      assert.equal((await olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "box", workspace: ws })).status, 200);
      // (its admins by its rules delete nothing of it there: it has no owner, its org governs it)
      assert.equal((await olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "admin" })).status, 200);
      assert.deepEqual(await refused(mia("DELETE", `/v1/workspaces/${ws}`)), [403, "forbidden"]);
      const answer = admin ? await operator("POST", `/v1/admin/workspaces/${ws}/delete`) : await olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}`);
      assert.equal(answer.status, 200);
      assert.deepEqual(await rows(h, "SELECT org FROM org_enrollments WHERE workspace_id = ?", ws), []);
    }
    await h.settled();
    const events = (await json(olga("GET", `/v1/orgs/${org}/audit?action=org.workspace.delete`))).events;
    assert.deepEqual(events.map((e: any) => e.target_id).sort(), ids.sort());
  } finally {
    await h.close();
  }
});

test("the operator's acts on an org are the platform's record alone, and those written here before are never read", async () => {
  const h = await harness();
  try {
    const { org, olga, operator } = await orgSetUp(h);
    // The operator renames the org, changes its pool, suspends it and lets it be again; its owner renames it after.
    for (const change of [{ name: "Acme Inc" }, { max_seats: 30 }, { status: "suspended" }, { status: "active" }]) {
      assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, change)).status, 200);
    }
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { name: "Acme Robotics" })).status, 200);
    await orgWorkspace(olga, org, "Team");
    await h.settled();
    const log = await h.object("ORG_AUDIT", org);
    const kept = (await log.list({ limit: 200 })).events as any[];
    assert.deepEqual(kept.map((e) => e.action).reverse(), ["org.member.add", "org.grant.add", "org.grant.add", "org.update", "org.workspace.create"]);
    assert.ok(kept.every((e) => e.actor_email !== "alice@example.test"));
    // The platform's record has each of them.
    const platform = JSON.stringify(await json(operator("GET", "/v1/admin/audit")));
    assert.match(platform, /org\.create/);
    assert.equal(platform.match(/"org\.update"/g)?.length, 4);

    // Written before the operator's acts were kept apart: delivered, kept, never listed nor exported.
    const [first] = kept.slice(-1);
    const old = ["org.create", "org.suspend", "org.resume"].map((action, i) => ({ ...first, id: `old${i}`, action, actor_email: "ops@example.test", created_at: first.created_at + i }));
    await log.deliver(org, { audit: old });
    assert.deepEqual((await log.list({ limit: 200 })).events.map((e: any) => e.id), kept.map((e) => e.id));
    // Paged, filtered by one of them, and exported: none of them, and no page cut short by them.
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await log.list({ limit: 2, cursor });
      assert.ok(page.events.length === 2 || page.next_cursor === null);
      paged.push(...page.events.map((e: any) => e.id));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(paged, kept.map((e) => e.id));
    assert.deepEqual((await log.list({ action: "org.create" })).events, []);
    assert.deepEqual((await json(olga("GET", `/v1/orgs/${org}/audit?action=org.suspend`))).events, []);
    const lines = await (await olga("GET", `/v1/orgs/${org}/audit/export`)).text();
    const csv = await (await olga("GET", `/v1/orgs/${org}/audit/export?format=csv`)).text();
    for (const text of [lines, csv]) {
      assert.ok(!text.includes("ops@example.test"));
      assert.ok(!/org\.(create|suspend|resume)/.test(text));
    }
    assert.equal(lines.trimEnd().split("\n").length, kept.length);
  } finally {
    await h.close();
  }
});

test("a filter reads by its own index, and an export past its most says it was cut short", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    await orgWorkspace(olga, org, "Team");
    await h.settled();
    const log = await h.object("ORG_AUDIT", org);
    const plan = async (where: string, ...args: unknown[]) => (await log.sqlRows(`EXPLAIN QUERY PLAN SELECT * FROM audit_events WHERE action NOT IN ('org.create', 'org.suspend', 'org.resume') AND ${where} ORDER BY created_at DESC, id DESC LIMIT 10`, ...args)).map((r: any) => r.detail as string).join("\n");
    assert.match(await plan("action = ?", "org.member.add"), /USING (COVERING )?INDEX audit_events_by_action/);
    assert.match(await plan("target_id = ?", org), /USING (COVERING )?INDEX audit_events_by_target/);
    // (an actor is asked by account or by email: each side of the OR by its own index)
    const byActor = await plan("(actor_sub = ? OR actor_email = ?)", sub.olga, "olga@example.test");
    assert.match(byActor, /USING (COVERING )?INDEX audit_events_by_actor_sub/);
    assert.match(byActor, /USING (COVERING )?INDEX audit_events_by_actor \(/);
    assert.doesNotMatch(byActor, /SCAN audit_events\b(?! USING)/);
    // (each filter's rows newest first, as without the indexes)
    const all = (await log.list({ limit: 200 })).events as any[];
    assert.deepEqual((await log.list({ action: "org.member.add" })).events.map((e: any) => e.id), all.filter((e) => e.action === "org.member.add").map((e) => e.id));
    assert.deepEqual((await log.list({ actor: sub.olga })).events.map((e: any) => e.id), all.filter((e) => e.actor_sub === sub.olga).map((e) => e.id));
    assert.deepEqual((await log.list({ target: org })).events.map((e: any) => e.id), all.filter((e) => e.target_id === org).map((e) => e.id));

    // At most `most` events, newest first, cut short where there were more; whole at exactly as many.
    const cut = await log.exportEvents({}, "jsonl", all.length - 1);
    assert.equal(cut.truncated, true);
    assert.deepEqual(cut.body.trimEnd().split("\n").map((l: string) => JSON.parse(l).id), all.slice(0, -1).map((e) => e.id));
    const whole = await log.exportEvents({}, "csv", all.length);
    assert.equal(whole.truncated, false);
    assert.equal(whole.body.trimEnd().split("\r\n").length, all.length + 1);
    assert.equal((await log.exportEvents({ action: "org.workspace.create" }, "jsonl", 1)).truncated, false);

    // Over HTTP: said only where it was cut short.
    const plain = await olga("GET", `/v1/orgs/${org}/audit/export`);
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get("x-truncated"), null);
    assert.equal((await plain.text()).trimEnd().split("\n").length, all.length);
    // (10,001 older events of one action, made where they are kept)
    await log.sqlRun(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
      INSERT INTO audit_events SELECT printf('bulk%05d', i), created_at - 1, actor_sub, actor_email, action, target_kind, target_id, target_label, detail FROM n, audit_events WHERE id = ?`, all[0].id);
    const full = await olga("GET", `/v1/orgs/${org}/audit/export?action=${all[0].action}`);
    assert.equal(full.headers.get("x-truncated"), "true");
    assert.equal((await full.text()).trimEnd().split("\n").length, 10_000);
  } finally {
    await h.close();
  }
});
