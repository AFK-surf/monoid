// The organization console's own bridge (pion/org-console/web/org_bridge.mjs) against the real API on the console's
// host (ORG_ORIGIN): every read and write the console makes, sent as the bridge sends it, its fetch handed to the
// Worker unchanged, so a request the bridge shapes one way and the API reads another fails here, not in a browser.
// A department's people go in and out by path alone (no body, no content-type), as a tab from before sent them too;
// an email with `..` in it is withdrawn, never taken for a path's way up; a refused session ends the console.
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb } from "../src/directory/db.ts";
import { initSchema, migrateOrgs } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";
// @ts-expect-error (plain JavaScript, its types the console's own)
import { bridge } from "../../pion/org-console/web/org_bridge.mjs";
import { harness } from "./harness.ts";
import { enroll, json, orgSetUp, orgWorkspace, rows, stationKey, team, type Harness } from "./org-fixture.ts";

type Reply = { status: number; data: any } | undefined;
type Sent = { url: string; init: RequestInit };

/** A console tab signed in with `tokens`: the bridge's own dispatch, what it sent, and what it posted to the page. */
function tab(h: Harness, tokens: { access_token: string; refresh_token: string }, more: Record<string, unknown> = {}) {
  const store = new Map<string, string>([["org.account", JSON.stringify(tokens)]]);
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  const sent: Sent[] = [];
  const posted: [string, any][] = [];
  const downloads: string[] = [];
  const files: Promise<string>[] = [];
  const page = {
    sessionStorage: storage, localStorage: storage, navigator: { language: "en" },
    location: { origin: "https://org.example.test", hostname: "org.example.test", pathname: "/", search: "" },
    history: { replaceState() {} },
    // (what an export hands the viewer to save: its name and its content, read from the object URL as it is clicked)
    document: { createElement: () => ({ click(this: { download: string; href: string }) {
      downloads.push(this.download);
      files.push(resolveObjectURL(this.href)?.text() ?? Promise.resolve(""));
    } }) },
    __mbhost: { post: (topic: string, data: string) => posted.push([topic, JSON.parse(data)]) },
    // (what the bridge sends, recorded and handed on as it is)
    fetch: (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return h.fetchOrg(url, init);
    },
    ...more,
  };
  const dispatch = bridge(page) as (ask: Record<string, unknown>) => Promise<Reply>;
  const api = async (method: string, path: string, body?: unknown, query?: Record<string, string>, format?: string) =>
    (await dispatch({ op: "api", method, path, body, query, format }))!;
  return { dispatch, api, sent, posted, downloads, files, store };
}

const ok = (r: { status: number; data: any }, what: string) => {
  assert.ok(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};

test("every read and write the console makes goes through its bridge to the API as the API reads it", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, operator } = await orgSetUp(h);
    const c = tab(h, await h.login("olga"));
    const o = `/v1/orgs/${org}`;

    // Who is signed in, their organizations, and this one.
    assert.equal(ok(await c.api("GET", "/v1/me"), "me").user.sub, sub.olga);
    assert.ok(ok(await c.api("GET", "/v1/orgs"), "orgs").orgs.some((x: any) => x.id === org));
    assert.equal(ok(await c.api("GET", o), "org").id, org);
    assert.equal(ok(await c.api("PATCH", o, { allow_member_create_ws: true }), "guardrail").allow_member_create_ws, true);

    // Departments: made, named again, moved, their people in and out by path alone, deleted.
    const rd = ok(await c.api("POST", `${o}/teams`, { name: "R&D", parent_id: null }), "team").id as string;
    const ops = ok(await c.api("POST", `${o}/teams`, { name: "Ops", parent_id: rd }), "sub-team").id as string;
    assert.ok(ok(await c.api("GET", `${o}/teams`), "teams").teams.some((t: any) => t.id === ops));
    ok(await c.api("PATCH", `${o}/teams/${ops}`, { name: "Operations" }), "rename");
    ok(await c.api("PATCH", `${o}/teams/${ops}`, { parent_id: null }), "move");
    for (const method of ["PUT", "DELETE", "PUT"]) {
      const at = c.sent.length;
      ok(await c.api(method, `${o}/teams/${ops}/members/${encodeURIComponent(sub.mia)}`), method);
      const { init } = c.sent[at]!;
      assert.equal(init.body, undefined);
      assert.equal(new Headers(init?.headers).has("content-type"), false, `${method} sent a content-type with no body`);
    }
    assert.deepEqual((await rows(h, "SELECT sub FROM org_team_members WHERE org = ? AND team_id = ?", org, ops)).map((r) => r.sub), [sub.mia]);
    // (a tab from before said an empty body was JSON: still taken)
    for (const method of ["DELETE", "PUT"]) {
      const old = await h.fetchOrg(`${o}/teams/${ops}/members/${sub.max}`, { method, headers: { authorization: `Bearer ${JSON.parse(c.store.get("org.account")!).access_token}`, "content-type": "application/json" } });
      assert.equal(old.status, 200, `${method} from before: ${await old.text()}`);
    }

    // People: invited, suspended and let back, offboarded; invitations withdrawn by their address as it is.
    const odd = ["a..b@example.test", "a+b@example.test"];
    const added = ok(await c.api("POST", `${o}/members`, { emails: ["fresh@example.test", ...odd], teams: [rd] }), "invite");
    assert.deepEqual(added.invited.sort(), ["a+b@example.test", "a..b@example.test", "fresh@example.test"]);
    assert.ok(ok(await c.api("GET", `${o}/members`), "members").members.some((m: any) => m.email === "a..b@example.test" && m.status === "pending"));
    for (const email of odd) ok(await c.api("DELETE", `${o}/invited/${encodeURIComponent(email)}`), `withdraw ${email}`);
    assert.deepEqual((await rows(h, "SELECT email FROM org_invited WHERE org = ? ORDER BY email", org)).map((r) => r.email), ["fresh@example.test"]);
    assert.equal(ok(await c.api("PATCH", `${o}/members/${encodeURIComponent(sub.max)}`, { status: "suspended" }), "suspend").status, "suspended");
    assert.equal(ok(await c.api("PATCH", `${o}/members/${encodeURIComponent(sub.max)}`, { status: "active" }), "restore").status, "active");

    // Roles and who holds them.
    assert.ok(ok(await c.api("GET", `${o}/roles`), "roles").roles.some((r: any) => r.id === "owner"));
    const role = ok(await c.api("POST", `${o}/roles`, { name: "Lead", description: "Leads", permissions: ["people.manage"], scope_kinds: ["team"] }), "role").id as string;
    ok(await c.api("PATCH", `${o}/roles/${role}`, { name: "Team lead", description: "Leads a team", permissions: ["people.manage"], scope_kinds: ["org", "team"] }), "role edit");
    const held = ok(await c.api("POST", `${o}/bindings`, { principal_type: "user", principal_id: sub.mia, role_id: role, scope_type: "team", scope_id: rd, expires_at: null }), "bind").id as string;
    assert.ok(ok(await c.api("GET", `${o}/bindings`), "bindings").bindings.some((b: any) => b.id === held));
    ok(await c.api("DELETE", `${o}/bindings/${held}`), "unbind");
    ok(await c.api("DELETE", `${o}/roles/${role}`), "role delete");

    // Workspaces: made, adopted (asked first), named again, their access read and given, deleted.
    const ws = ok(await c.api("POST", `${o}/workspaces`, { name: "Builds", team_id: rd }), "workspace").id as string;
    const own = (await json(olga("POST", "/v1/workspaces", { name: "Side" }))).id as string;
    const dry = ok(await c.api("POST", `${o}/workspaces/adopt`, { workspace: own, dry_run: true, team_id: null }), "adopt dry run");
    assert.deepEqual(dry.guests, []);
    assert.equal(ok(await c.api("POST", `${o}/workspaces/adopt`, { workspace: own, team_id: null }), "adopt").adopted, true);
    ok(await c.api("PATCH", `${o}/workspaces/${ws}`, { name: "Builds 2" }), "workspace rename");
    const access = ok(await c.api("POST", `${o}/bindings`, { principal_type: "team", principal_id: ops, role_id: "ws_member", scope_type: "workspace", scope_id: ws, expires_at: null }), "access").id as string;
    assert.ok(ok(await c.api("GET", `${o}/workspaces/${ws}/access`), "rules").rules.some((r: any) => r.id === access));
    assert.ok(ok(await c.api("GET", `${o}/access`, undefined, { workspace: ws }), "review").members.some((m: any) => m.sub === sub.mia));
    assert.ok(ok(await c.api("GET", `${o}/workspaces`), "workspaces").workspaces.some((w: any) => w.id === own));

    // Pools: made, a description past 500 code points refused never cut (one past the BMP one, not two), given a
    // workspace and taken it back, deleted.
    const refused = (r: { status: number; data: any }) => [r.status, r.data.error];
    const long = "界".repeat(501);
    assert.deepEqual(refused(await c.api("POST", `${o}/pools`, { name: "Long", description: long, isolation_mode: "sandboxed", team_id: null })), [400, "description_too_long"]);
    assert.deepEqual(refused(await c.api("POST", `${o}/pools`, { name: "Faces", description: "😀".repeat(501), isolation_mode: "sandboxed", team_id: null })), [400, "description_too_long"]);
    const faces = ok(await c.api("POST", `${o}/pools`, { name: "Faces", description: "😀".repeat(500), isolation_mode: "sandboxed", team_id: null }), "pool of 500 emoji").id as string;
    const pool = ok(await c.api("POST", `${o}/pools`, { name: "Build pool", description: "界".repeat(500), isolation_mode: "sandboxed", team_id: null }), "pool").id as string;
    assert.deepEqual(refused(await c.api("PATCH", `${o}/pools/${pool}`, { description: long })), [400, "description_too_long"]);
    assert.deepEqual(refused(await c.api("PATCH", `${o}/pools/${faces}`, { description: "😀".repeat(501) })), [400, "description_too_long"]);
    const kept = ok(await c.api("GET", `${o}/pools`), "pools").pools;
    assert.equal(Array.from(kept.find((p: any) => p.id === pool).description as string).length, 500);
    assert.equal(kept.find((p: any) => p.id === faces).description, "😀".repeat(500));
    ok(await c.api("DELETE", `${o}/pools/${faces}`), "pool delete");
    ok(await c.api("PUT", `${o}/pools/${pool}/workspaces/${ws}`, { allow_vault_inject: true }), "pool bind");
    ok(await c.api("DELETE", `${o}/pools/${pool}/workspaces/${ws}`), "pool unbind");
    ok(await c.api("DELETE", `${o}/pools/${pool}`), "pool delete");

    // Stations: an enrollment, the station given the workspace (none was: `replace` null), let go.
    const enrollment = ok(await c.api("POST", `${o}/stations/enrollments`, { name: "agent", mode: "agent", lang: "en" }), "enrollment");
    const agent = await stationKey();
    assert.equal((await enroll(h, agent, enrollment.token)).status, 200);
    assert.ok(ok(await c.api("GET", `${o}/stations`), "stations").stations.some((s: any) => s.id === agent.id));
    ok(await c.api("PATCH", `${o}/stations/${agent.id}`, { workspace: ws, replace: null }), "agent station");
    assert.deepEqual((await c.api("PATCH", `${o}/stations/${agent.id}`, { workspace: own, replace: null })).data.error, "station_changed");
    ok(await c.api("DELETE", `${o}/stations/${agent.id}`), "station release");

    // Keys.
    const key = ok(await c.api("POST", `${o}/provision-keys`, { name: "fleet", mode: "agent", days: 30 }), "key");
    assert.ok(ok(await c.api("GET", `${o}/provision-keys`), "keys").keys.some((k: any) => k.id === key.id));
    ok(await c.api("DELETE", `${o}/provision-keys/${key.id}`), "revoke");

    // Offboarding, and the workspace deleted.
    ok(await c.api("POST", `${o}/members/${encodeURIComponent(sub.max)}/offboard`, { mode: "remove" }), "offboard");
    ok(await c.api("DELETE", `${o}/workspaces/${ws}`), "workspace delete");
    ok(await c.api("DELETE", `${o}/teams/${ops}`), "team delete");

    // The log, a page of it and both exports; past the most one export holds, it says so and where the next begins.
    assert.ok(ok(await c.api("GET", `${o}/audit`, undefined, { limit: "8", action: "", actor: "" }), "audit").events.length > 0);
    for (const format of ["csv", "jsonl"]) assert.deepEqual(ok(await c.api("GET", `${o}/audit/export`, undefined, { format }, format), format), {});
    assert.deepEqual(c.downloads, ["audit.csv", "audit.jsonl"]);
    // (what each holds: the log's rows, a CSV with its header and the JSONL one record a line)
    const [csv, jsonl] = await Promise.all(c.files);
    const lines = csv!.trim().split("\n");
    assert.match(lines[0]!, /action/);
    assert.ok(lines.some((l) => l.includes("org.team.create")), csv);
    const records = jsonl!.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(records.length > 0 && records.some((e: any) => e.action === "org.team.create"), jsonl);
    await h.settled();
    const log = await h.object("ORG_AUDIT", org);
    const many = Array.from({ length: 10_001 }, (_, i) => ({ id: `e${String(i).padStart(6, "0")}`, created_at: 1_000 + i, actor_sub: "s", actor_email: "lin@example.com", action: "org.member.add", target_kind: "member", target_id: "m", target_label: "x", detail: "{}" }));
    await log.deliver(org, { audit: many });
    const cut = ok(await c.api("GET", `${o}/audit/export`, undefined, { format: "csv" }, "csv"), "cut export");
    assert.equal(cut.truncated, "true");
    assert.ok(typeof cut.next_cursor === "string" && cut.next_cursor.length > 0);
    assert.deepEqual(ok(await c.api("GET", `${o}/audit/export`, undefined, { format: "csv", cursor: cut.next_cursor }, "csv"), "next batch"), {});

    // A suspended organization reads, and refuses every write as such.
    await json(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" }));
    assert.equal((await c.api("GET", `${o}/teams`)).status, 200);
    const refusedWrite = await c.api("POST", `${o}/teams`, { name: "Late", parent_id: null });
    assert.deepEqual([refusedWrite.status, refusedWrite.data.error], [403, "org_suspended"]);

    // A path leaving the API never leaves the tab.
    for (const path of [`${o}/../x`, `${o}/%2e%2e/x`, `${o}/teams?x=1`]) await assert.rejects(c.dispatch({ op: "api", path }), /invalid_path/);
  } finally {
    await h.close();
  }
});

test("an email invited by two departments' admins joins each department its own inviter may still put people in", async () => {
  // (eleven sign-ins in a minute from the tests' one address: the org's people, two admins again and two invitations)
  const h = await harness({ loginLimitTimes: 2 });
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const a = await team(olga, org, "A");
    const b = await team(olga, org, "B");
    const admins = { mia: a, max: b };
    const bindingOf: Record<string, string> = {};
    for (const [who, t] of Object.entries(admins)) {
      bindingOf[who] = (await json(olga("POST", `/v1/orgs/${org}/bindings`, { principal_type: "user", principal_id: sub[who as "mia" | "max"], role_id: "team_admin", scope_type: "team", scope_id: t }))).id;
    }
    const mia = tab(h, await h.login("mia"));
    const max = tab(h, await h.login("max"));
    for (const email of ["newbie@example.test", "later@example.test"]) {
      ok(await mia.api("POST", `/v1/orgs/${org}/members`, { emails: [email], teams: [a] }), `mia invites ${email}`);
      ok(await max.api("POST", `/v1/orgs/${org}/members`, { emails: [email], teams: [b] }), `max invites ${email}`);
    }
    const kept = await rows(h, "SELECT initial_teams_json, initial_team_inviters_json FROM org_invited WHERE org = ? AND email = ?", org, "newbie@example.test");
    assert.deepEqual(JSON.parse(kept[0]!.initial_team_inviters_json as string), { [a]: sub.mia, [b]: sub.max });
    const teamsOf = async (who: string) => (await rows(h, "SELECT team_id FROM org_team_members WHERE org = ? AND sub = ? ORDER BY team_id", org, who)).map((r) => r.team_id as string);

    // Both inviters still may: into both.
    const newbie = await h.login("newbie");
    assert.deepEqual(await teamsOf(newbie.subject), [a, b].sort());
    // One of them no longer may: into the other's alone.
    await json(olga("DELETE", `/v1/orgs/${org}/bindings/${bindingOf.mia}`));
    const late = await h.login("later");
    assert.deepEqual(await teamsOf(late.subject), [b]);
    const log = await h.object("ORG_AUDIT", org);
    await h.settled();
    const activated = (await log.list({ action: "org.member.activate" })).events.map((e: any) => JSON.parse(e.detail));
    assert.ok(activated.some((d: any) => JSON.stringify(d.skipped_teams) === JSON.stringify([a])));
  } finally {
    await h.close();
  }
});

test("an invitation kept from before names no inviter per team: its first inviter stands for each", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const a = await team(olga, org, "A");
    await json(olga("POST", `/v1/orgs/${org}/members`, { emails: ["early@example.test"], teams: [a] }));
    const directory = await h.object("DIRECTORY", "primary");
    await directory.sqlRows("UPDATE org_invited SET initial_team_inviters_json = NULL WHERE org = ? AND email = ?", org, "early@example.test");
    const b = await team(olga, org, "B");
    await json(olga("POST", `/v1/orgs/${org}/members`, { emails: ["early@example.test"], teams: [b] }));
    const kept = await rows(h, "SELECT initial_team_inviters_json FROM org_invited WHERE org = ? AND email = ?", org, "early@example.test");
    assert.deepEqual(JSON.parse(kept[0]!.initial_team_inviters_json as string), { [a]: sub.olga, [b]: sub.olga });
    const early = await h.login("early");
    assert.deepEqual((await rows(h, "SELECT team_id FROM org_team_members WHERE org = ? AND sub = ? ORDER BY team_id", org, early.subject)).map((r) => r.team_id), [a, b].sort());
  } finally {
    await h.close();
  }
});

test("a session refused as its events reconnect ends the console at once, with the ways to sign in again", async () => {
  const h = await harness();
  try {
    const { org } = await orgSetUp(h);
    const sockets: { closed?: boolean; onclose?: () => void; close(): void }[] = [];
    let timer: (() => Promise<void>) | undefined;
    class Socket {
      onclose?: () => void;
      constructor() { sockets.push(this as never); }
      close() { this.onclose?.(); }
    }
    const c = tab(h, { access_token: "ended", refresh_token: "ended" }, {
      WebSocket: Socket,
      setTimeout: (fn: () => Promise<void>) => { timer = fn; return 1; },
      clearTimeout: () => {},
    });
    await c.dispatch({ op: "route", body: { org, tab: "teams", lang: "en", dark: false } });
    assert.equal(sockets.length, 1);
    sockets[0]!.close();
    await timer!();
    assert.equal(sockets.length, 1, "a socket opened for an ended session");
    assert.equal(c.store.get("org.account"), undefined);
    const ended = c.posted.filter(([, m]) => m.op === "sessionEnded");
    assert.equal(ended.length, 1);
    assert.equal(typeof ended[0]![1].data.auth, "object");
    assert.deepEqual(c.sent.map((s) => s.url), ["/v1/me", "/v1/auth/refresh", "/v1/auth/methods"]);
    assert.equal((await h.fetchOrg("/v1/me", { headers: { authorization: "Bearer ended" } })).status, 401);
  } finally {
    await h.close();
  }
});

test("one department invited into again names its newest inviter alone: the first one's role taken leaves it", async () => {
  const h = await harness({ loginLimitTimes: 2 });
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const a = await team(olga, org, "A");
    const bindingOf: Record<string, string> = {};
    for (const who of ["mia", "max"] as const) {
      bindingOf[who] = (await json(olga("POST", `/v1/orgs/${org}/bindings`, { principal_type: "user", principal_id: sub[who], role_id: "team_admin", scope_type: "team", scope_id: a }))).id;
    }
    const mia = tab(h, await h.login("mia"));
    const max = tab(h, await h.login("max"));
    ok(await mia.api("POST", `/v1/orgs/${org}/members`, { emails: ["twice@example.test"], teams: [a] }), "mia invites");
    ok(await max.api("POST", `/v1/orgs/${org}/members`, { emails: ["twice@example.test"], teams: [a] }), "max invites again");
    const kept = await rows(h, "SELECT initial_team_inviters_json FROM org_invited WHERE org = ? AND email = ?", org, "twice@example.test");
    assert.deepEqual(JSON.parse(kept[0]!.initial_team_inviters_json as string), { [a]: sub.max });
    // (mia, no longer its inviter, loses her role: max still may, so the department stands)
    await json(olga("DELETE", `/v1/orgs/${org}/bindings/${bindingOf.mia}`));
    const twice = await h.login("twice");
    assert.deepEqual((await rows(h, "SELECT team_id FROM org_team_members WHERE org = ? AND sub = ?", org, twice.subject)).map((r) => r.team_id), [a]);
  } finally {
    await h.close();
  }
});

test("one managing people alone is told which departments it may not put itself into, and is refused there", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const o = `/v1/orgs/${org}`;
    const blocked = await team(olga, org, "Builders");
    const free = await team(olga, org, "Readers");
    const ws = await orgWorkspace(olga, org, "Builds");
    // (a lasting rule over the workspace for the department; a passing one with its reason another's)
    await json(olga("POST", `${o}/bindings`, { principal_type: "team", principal_id: blocked, role_id: "ws_member", scope_type: "workspace", scope_id: ws, expires_at: null }));
    await json(olga("POST", `${o}/bindings`, { principal_type: "user", principal_id: sub.mia, role_id: "people_admin", scope_type: "org" }));
    const mia = tab(h, await h.login("mia"));
    const teams = ok(await mia.api("GET", `${o}/teams`), "teams").teams as { id: string; self_blocked_subs?: string[] }[];
    assert.deepEqual(teams.find((t) => t.id === blocked)!.self_blocked_subs, [sub.mia]);
    assert.deepEqual(teams.find((t) => t.id === free)!.self_blocked_subs, []);
    // (said of the reader's own accounts alone: the owner, managing every workspace, is refused none)
    const own = ok(await tab(h, await h.login("olga")).api("GET", `${o}/teams`), "owner's teams").teams as { id: string; self_blocked_subs?: string[] }[];
    assert.deepEqual(own.find((t) => t.id === blocked)!.self_blocked_subs, []);
    assert.deepEqual(own.find((t) => t.id === free)!.self_blocked_subs, []);
    const put = await mia.api("PUT", `${o}/teams/${blocked}/members/${encodeURIComponent(sub.mia)}`);
    assert.deepEqual([put.status, put.data.error], [403, "forbidden"], JSON.stringify(put.data));
    ok(await mia.api("PUT", `${o}/teams/${free}/members/${encodeURIComponent(sub.mia)}`), "into a department letting it in nowhere");
    ok(await mia.api("PUT", `${o}/teams/${blocked}/members/${encodeURIComponent(sub.max)}`), "another into the department");
  } finally {
    await h.close();
  }
});

test("an account of the caller's email not in the org is told of, and inviting the email into the department refused", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const o = `/v1/orgs/${org}`;
    const ws = await orgWorkspace(olga, org, "Builds");
    const kept = await team(olga, org, "Kept");
    const blocked = await team(olga, org, "Builders");
    // (mia in for good by a department of hers; managing people over the org, not its workspaces)
    await json(olga("PUT", `${o}/teams/${kept}/members/${encodeURIComponent(sub.mia)}`));
    for (const t of [kept, blocked]) await json(olga("POST", `${o}/bindings`, { principal_type: "team", principal_id: t, role_id: "ws_member", scope_type: "workspace", scope_id: ws, expires_at: null }));
    await json(olga("POST", `${o}/bindings`, { principal_type: "user", principal_id: sub.mia, role_id: "people_admin", scope_type: "org" }));
    // (another account of mia's email, in no org: an invitation of the email would bring it in)
    const other = (await h.login("mia-other")).subject;
    const directory = await h.object("DIRECTORY", "primary");
    await directory.sqlRows("UPDATE users SET email = ?, email_lower = ? WHERE sub = ?", "mia@example.test", "mia@example.test", other);
    const mia = tab(h, await h.login("mia"));
    const teams = ok(await mia.api("GET", `${o}/teams`), "teams").teams as { id: string; self_blocked_subs: string[] }[];
    assert.deepEqual(teams.find((t) => t.id === blocked)!.self_blocked_subs, [other]);
    // (mia herself, in for good already, gains nothing by either; the other account would by both)
    assert.deepEqual(teams.find((t) => t.id === kept)!.self_blocked_subs, [other]);
    const asked = await mia.api("POST", `${o}/members`, { emails: ["mia@example.test"], teams: [blocked] });
    assert.deepEqual([asked.status, asked.data.error], [403, "forbidden"]);
    // Managing the org's workspaces too, she is told of none and invites her email in.
    await json(olga("POST", `${o}/bindings`, { principal_type: "user", principal_id: sub.mia, role_id: "org_admin", scope_type: "org" }));
    const now = ok(await mia.api("GET", `${o}/teams`), "teams as admin").teams as { id: string; self_blocked_subs: string[] }[];
    assert.deepEqual([now.find((t) => t.id === blocked)!.self_blocked_subs, now.find((t) => t.id === kept)!.self_blocked_subs], [[], []]);
    ok(await mia.api("POST", `${o}/members`, { emails: ["mia@example.test"], teams: [blocked] }), "invites her email in");
  } finally {
    await h.close();
  }
});

test("a department is told which parents moving it would let its caller in longer by, as the move itself checks", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const o = `/v1/orgs/${org}`;
    const ws = await orgWorkspace(olga, org, "Builds");
    const p = await team(olga, org, "P");
    const s = await team(olga, org, "S", p);
    const q = await team(olga, org, "Q");
    const q2 = await team(olga, org, "Q2");
    const r = await team(olga, org, "R");
    for (const who of [sub.olga, sub.mia]) await json(olga("PUT", `${o}/teams/${s}/members/${encodeURIComponent(who)}`));
    await json(olga("POST", `${o}/bindings`, { principal_type: "user", principal_id: sub.mia, role_id: "people_admin", scope_type: "org" }));
    // (given by another: the old parent's half hour, an intervention's hour under Q, an hour without a reason under Q2)
    const now = h.now();
    const rule = (t: string, expires_at: number, reason?: string) => json(adam("POST", `${o}/bindings`, { principal_type: "team", principal_id: t, role_id: "ws_member", scope_type: "workspace", scope_id: ws, expires_at, ...(reason ? { reason } : {}) }));
    await rule(p, now + 1800);
    await rule(q, now + 3600, "on call");
    await rule(q2, now + 3600);
    // HR, not managing the workspace, may not move its own department where that lets it in longer, reason or not.
    const hr = tab(h, await h.login("mia"));
    const asHr = ok(await hr.api("GET", `${o}/teams`), "teams").teams as { id: string; self_move_blocked: string[] }[];
    assert.deepEqual([...asHr.find((t) => t.id === s)!.self_move_blocked].sort(), [q, q2].sort());
    assert.deepEqual(asHr.find((t) => t.id === q)!.self_move_blocked, []);
    const refused = await hr.api("PATCH", `${o}/teams/${s}`, { parent_id: q2 });
    assert.deepEqual([refused.status, refused.data.error], [403, "forbidden"]);
    ok(await hr.api("PATCH", `${o}/teams/${s}`, { parent_id: r }), "moved where it lets nobody in");
    // The owner, managing every workspace, is refused no move.
    const owner = tab(h, await h.login("olga"));
    const asOwner = ok(await owner.api("GET", `${o}/teams`), "owner's teams").teams as { id: string; self_move_blocked: string[] }[];
    assert.deepEqual(asOwner.find((t) => t.id === s)!.self_move_blocked, []);
    ok(await owner.api("PATCH", `${o}/teams/${s}`, { parent_id: q2 }), "moved under a passing rule");
  } finally {
    await h.close();
  }
});

test("one whose last role is taken is told at once, so its console lets the organization go", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const token = (await h.login("aud")).access_token;
    const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
    assert.equal(response.status, 101);
    const socket = response.webSocket!;
    socket.accept();
    const got: any[] = [];
    socket.addEventListener("message", (e) => void (e.data === "pong" || got.push(JSON.parse(e.data as string))));
    const held = (await json(olga("GET", `/v1/orgs/${org}/bindings`))).bindings.find((b: any) => b.principal_id === sub.aud);
    await json(olga("DELETE", `/v1/orgs/${org}/bindings/${held.id}`));
    await h.settled();
    await h.heard(socket);
    const told = got.find((e) => e.type === "org" && e.id === org);
    assert.ok(told && told.lists.includes("overview") && told.lists.includes("bindings"), JSON.stringify(got));
    socket.close();
  } finally {
    await h.close();
  }
});

test("a role switched where another rule already gives it takes the switched one away, the lasting one as it was", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const o = `/v1/orgs/${org}`;
    const t = await team(olga, org, "Ops");
    const ws = await orgWorkspace(olga, org, "Builds");
    const c = tab(h, await h.login("olga"));
    const lasting = ok(await c.api("POST", `${o}/bindings`, { principal_type: "team", principal_id: t, role_id: "ws_member", scope_type: "workspace", scope_id: ws, expires_at: null }), "lasting member").id as string;
    const soon = h.now() + 3600;
    const passing = ok(await c.api("POST", `${o}/bindings`, { principal_type: "team", principal_id: t, role_id: "ws_admin", scope_type: "workspace", scope_id: ws, expires_at: soon }), "passing admin").id as string;
    // (the console's switch of the admin rule to member: its delete alone)
    ok(await c.api("DELETE", `${o}/bindings/${passing}`), "switch");
    const rules = ok(await c.api("GET", `${o}/workspaces/${ws}/access`), "rules").rules as { id: string; role: string; expires_at: number | null }[];
    assert.deepEqual(rules.map((r) => [r.id, r.role, r.expires_at]), [[lasting, "member", null]]);
  } finally {
    await h.close();
  }
});

test("the inviters' column is added to an invitations table from before it, as often as the Directory starts", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const sql = {
      exec(query: string, ...args: SQLInputValue[]) {
        if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          const found = sqlite.prepare(query).all(...args);
          return { toArray: () => found };
        }
        if (args.length === 0) sqlite.exec(query);
        else sqlite.prepare(query).run(...args);
        return { toArray: () => [] };
      },
    };
    const db = new DirectoryDb({ storage: { sql, transactionSync: <T>(f: () => T) => f() } } as unknown as DurableObjectState, {} as Env);
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    // (the table as it was: no inviters, one invitation kept)
    sqlite.exec("ALTER TABLE org_invited DROP COLUMN initial_team_inviters_json");
    sqlite.exec("PRAGMA foreign_keys = OFF");
    sqlite.exec(`INSERT INTO org_invited (org, email, initial_teams_json, added_by, added_at) VALUES ('o', 'early@example.test', '["t"]', 'olga', 1)`);
    const columns = () => sqlite.prepare("PRAGMA table_info(org_invited)").all().map((r) => (r as { name: string }).name).filter((n) => n === "initial_team_inviters_json");
    assert.deepEqual(columns(), []);
    migrateOrgs(db);
    migrateOrgs(db);
    assert.deepEqual(columns(), ["initial_team_inviters_json"]);
    assert.deepEqual(sqlite.prepare("SELECT email, initial_teams_json, initial_team_inviters_json, added_by FROM org_invited").all().map((r) => ({ ...r })), [
      { email: "early@example.test", initial_teams_json: '["t"]', initial_team_inviters_json: null, added_by: "olga" },
    ]);
  } finally {
    sqlite.close();
  }
});
