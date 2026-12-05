// station/test/projects-routes.test.ts and preset-projects / presets routes on the host, over the member door: a
// workspace's PROJECTS.jsonl read and set where Node keeps it (the agent home), a chat classified by a person locked
// against agents and its project registered, each person's default project per preset in the store's
// `preset_projects`, a preset made by an app from before kept in the workspace's presets.json; a read-only member
// changes none of it. Under scripts/native.ts run (mesh runner), as member-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function ask(conn: Connection, method: string, path: string, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: bytes ? { "content-type": "application/json" } : {} });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test("a workspace's projects and presets over the member door: kept where Node keeps them, a person's alone", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [memberEp, viewerEp] = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(memberEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", memberEp.id(), "member"))).conn;
    const viewer = (await openAdminConn(viewerEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", viewerEp.id(), "viewer", { sub: "user-ann", email: "ann@example.com" }))).conn;

    // PROJECTS.jsonl in the agent home, a line a project sorted by its name's bytes, as info.ts writes it.
    const set = await ask(member, "PUT", "/projects/info", { name: "Pion", note: "the language", refs: ["https://x"] });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(Object.keys(set.json.projects), ["Pion"]);
    const file = () => readFileSync(join(a.data, "agent", "PROJECTS.jsonl"), "utf8");
    assert.match(file(), /^\{"name":"Pion","note":"the language","noteAt":\d+,"refs":\["https:\/\/x"\],"refsAt":\d+,"refAts":\{"https:\/\/x":\d+\},"updatedAt":\d+\}\n$/);
    assert.equal((await ask(member, "PUT", "/projects/info", { note: "x" })).status, 400);
    assert.equal((await ask(viewer, "PUT", "/projects/info", { name: "Pion", note: "a viewer's" })).status, 403);
    assert.equal((await ask(viewer, "GET", "/projects/info")).json.projects.Pion.note, "the language");

    // A chat classified by a person: locked against agents, its project registered.
    const made = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "p", title: "a chat" });
    assert.equal(made.status, 200, made.text);
    const thread = made.json.thread.id as number;
    const classed = await ask(member, "PUT", `/threads/${thread}/classification`, { project: " Monoid ", tags: ["ui", "ui"] });
    assert.equal(classed.status, 200, classed.text);
    assert.deepEqual([classed.json.changed, classed.json.thread.project, classed.json.thread.projectLocked, classed.json.thread.tags], [true, "Monoid", true, ["ui"]]);
    assert.ok(file().startsWith('{"name":"Monoid","updatedAt":'), file());
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    assert.deepEqual({ ...db.prepare("SELECT project, project_locked, tags FROM threads WHERE id = ?").get(thread) }, { project: "Monoid", project_locked: 1, tags: '["ui"]' });
    assert.equal((await ask(member, "PUT", "/threads/99999/classification", { project: "Monoid" })).status, 404);

    // A person's default project per preset: theirs alone, merged by rev.
    const put = await ask(member, "PUT", "/preset-projects", { presetProjects: { p1: { project: "Pion", rev: 1, at: 5 } } });
    assert.equal(put.status, 200, put.text);
    assert.deepEqual(put.json, { presetProjects: { p1: { project: "Pion", rev: 1, at: 5 } } });
    const older = await ask(member, "PUT", "/preset-projects", { presetProjects: { p1: { project: "Old", rev: 1, at: 4 } } });
    assert.equal(older.json.presetProjects.p1.project, "Pion");
    const rows = db.prepare("SELECT workspace, json FROM preset_projects").all() as { workspace: string; json: string }[];
    assert.deepEqual(rows.map((r) => [r.workspace, JSON.parse(r.json).p1.project]), [["w1", "Pion"]]);
    assert.deepEqual((await ask(viewer, "GET", "/preset-projects")).json, { presetProjects: {} });
    assert.equal((await ask(member, "PUT", "/preset-projects", { presetProjects: { "bad id": { project: null, rev: 1, at: 0 } } })).status, 400);
    db.close();

    // A preset an app from before makes: kept in the workspace's presets.json, its folder's origin named.
    const folder = fresh("folder");
    mkdirSync(join(folder, ".git"), { recursive: true });
    writeFileSync(join(folder, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/app.git\n');
    const preset = await ask(member, "POST", "/presets", { name: "Web", dirs: [folder] });
    assert.equal(preset.status, 200, preset.text);
    const kept = readJson(join(a.data, "agent", "presets.json"));
    assert.deepEqual([kept.presets.length, kept.presets[0].name, kept.presets[0].dirs[0].repo, kept.gone], [1, "Web", "github.com/acme/app", []]);
    const listed = await ask(member, "GET", "/presets");
    assert.equal(listed.status, 200, listed.text);
    assert.ok(JSON.stringify(listed.json).includes('"Web"'), listed.text);
    assert.equal((await ask(viewer, "POST", "/presets", { name: "Viewer's", dirs: [folder] })).status, 403);
  } finally {
    await memberEp.close();
    await viewerEp.close();
    await station.stop();
  }
});
